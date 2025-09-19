// server.js
// Run: node server.js
// Install: npm init -y && npm install ws fs

const WebSocket = require("ws");
const fs = require("fs");
const wss = new WebSocket.Server({ port: 8080 });

console.log("CasinoX WebSocket running on ws://localhost:8080");

// === File paths ===
const USERS_FILE = "./users.json";
const TX_FILE = "./transactions.json";

// === Load data ===
let users = fs.existsSync(USERS_FILE) ? JSON.parse(fs.readFileSync(USERS_FILE)) : {};
let transactions = fs.existsSync(TX_FILE) ? JSON.parse(fs.readFileSync(TX_FILE)) : [];

function saveUsers() { fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2)); }
function saveTx() { fs.writeFileSync(TX_FILE, JSON.stringify(transactions, null, 2)); }
function genId(prefix="id"){ return prefix+"_"+Math.random().toString(36).slice(2,9); }

// === Game state ===
const gameState = {
  isActive: false,
  crashed: false,
  multiplier: 1.0,
  crashPoint: null,
  activeBets: new Map(),
  totalBetAmount: 0,
  totalBetsCount: 0,
  totalCashedOut: 0
};

// === Helper ===
function broadcast(data, filterFn) {
  const msg = JSON.stringify(data);
  wss.clients.forEach(c => {
    if (c.readyState === WebSocket.OPEN && (!filterFn || filterFn(c))) c.send(msg);
  });
}

// === Game loop ===
function startGame(crashAt = null) {
  gameState.isActive = true;
  gameState.crashed = false;
  gameState.multiplier = 1.0;
  gameState.crashPoint = crashAt || (Math.random()*10+1).toFixed(2);

  broadcast({ type: "game:start", crashPoint: gameState.crashPoint });

  const interval = setInterval(() => {
    if (!gameState.isActive) { clearInterval(interval); return; }

    gameState.multiplier += (gameState.multiplier < 2 ? 0.01 : 0.05);
    broadcast({ type: "game:update", multiplier: gameState.multiplier });

    if (gameState.multiplier >= gameState.crashPoint) {
      gameState.isActive = false;
      gameState.crashed = true;
      broadcast({ type: "game:crash", multiplier: gameState.multiplier });
      clearInterval(interval);

      // resolve lost bets
      for (let [betId, bet] of gameState.activeBets.entries()) {
        const u = users[bet.username];
        if (u) {
          // user already paid bet on place_bet, nothing to refund
          wsSendToUser(bet.username, {
            type: "bet:lost",
            betId,
            balance: u.mainBalance
          });
        }
      }
      gameState.activeBets.clear();
      saveUsers();
    }
  }, 200);
}

function wsSendToUser(username, data) {
  wss.clients.forEach(c => {
    if (c.user === username && c.readyState === WebSocket.OPEN) {
      c.send(JSON.stringify(data));
    }
  });
}

// === Handle connections ===
wss.on("connection", (ws) => {
  ws.on("message", (raw) => {
    let msg; try { msg = JSON.parse(raw); } catch { return; }

    // === Signup ===
    if (msg.type === "signup") {
      if (users[msg.username]) {
        ws.send(JSON.stringify({ type:"signup", ok:false, message:"User exists" }));
      } else {
        users[msg.username] = { username: msg.username, password: msg.password, mainBalance: 0, bonusBalance: 0, blocked: false };
        saveUsers();
        ws.send(JSON.stringify({ type:"signup", ok:true, message:"Signup ok" }));
      }
      return;
    }

    // === Login ===
    if (msg.type === "login") {
      const u = users[msg.username];
      if (!u || u.password !== msg.password) {
        ws.send(JSON.stringify({ type:"login", ok:false, message:"Invalid" }));
      } else {
        ws.user = u.username;
        ws.send(JSON.stringify({ type:"login", ok:true, user:u }));
      }
      return;
    }

    // === Place Bet ===
    if (msg.type === "place_bet") {
      const u = users[ws.user];
      if (u && !u.blocked && u.mainBalance >= msg.amount && gameState.isActive) {
        u.mainBalance -= msg.amount;
        saveUsers();
        const betId = genId("bet");
        gameState.activeBets.set(betId,{ username: ws.user, amount: msg.amount });
        ws.send(JSON.stringify({ type:"bet:placed", betId, balance: u.mainBalance }));
      }
      return;
    }

    // === Cashout ===
    if (msg.type === "cashout") {
      const bet = gameState.activeBets.get(msg.betId);
      if (bet && gameState.isActive) {
        const u = users[bet.username];
        const win = Math.floor(bet.amount*gameState.multiplier);
        u.mainBalance += win;
        saveUsers();
        wsSendToUser(u.username,{ type:"cashout:success", betId:msg.betId, win, balance:u.mainBalance });
        gameState.activeBets.delete(msg.betId);
      }
      return;
    }

    // === Deposit / Withdraw Request ===
    if (msg.type === "tx:request") {
      const tx = { id: genId("tx"), username: ws.user, txType: msg.txType, amount: msg.amount, status: "pending", time: Date.now() };
      transactions.push(tx);
      saveTx();
      broadcast({ type:"tx:new", tx }, c=>c.isAdmin);
      ws.send(JSON.stringify({ type:"tx:submitted", tx }));
      return;
    }

    // === Admin resolve transaction ===
    if (msg.type === "tx:resolve" && ws.isAdmin) {
      const tx = transactions.find(t => t.id===msg.id);
      if (tx) {
        tx.status = msg.action;
        const u = users[tx.username];
        if (u) {
          if (msg.action==="approve" && tx.txType==="deposit") u.mainBalance += tx.amount;
          if (msg.action==="approve" && tx.txType==="withdraw" && u.mainBalance>=tx.amount) u.mainBalance -= tx.amount;
          saveUsers();
          wsSendToUser(u.username,{ type:"tx:resolved", tx, balance:u.mainBalance });
        }
        saveTx();
      }
      return;
    }

    // === Admin login ===
    if (msg.type === "auth" && msg.role==="admin") {
      if (msg.username==="confido" && msg.password==="201020") {
        ws.isAdmin=true;
        ws.send(JSON.stringify({ type:"auth", ok:true, role:"admin", users, transactions }));
      } else {
        ws.send(JSON.stringify({ type:"auth", ok:false }));
      }
      return;
    }

    // === Admin game control ===
    if (msg.type==="game:control" && ws.isAdmin) {
      if (msg.action==="start") startGame(msg.crashAt);
      if (msg.action==="reset") gameState.isActive=false;
      return;
    }
  });
});