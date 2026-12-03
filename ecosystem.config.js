// PM2 config for self-hosting on a VPS (Koyeb doesn't use this file — it runs `npm start`).
//
//   npm i -g pm2
//   pm2 start ecosystem.config.js
//   pm2 save && pm2 startup     # survive reboots
//
// Secrets (DATABASE_URL, INTAKE_KEY, …) belong in a `.env` file next to this
// config — config.js loads it with dotenv. Don't put them in here.
module.exports = {
  apps: [{
    name: "juness",
    script: "index.js",
    cwd: __dirname,               // wherever the repo is checked out
    env: {
      NODE_ENV: "production",
      PORT: process.env.PORT || 6898   // .env or shell PORT wins if set
    },
    autorestart: true,
    max_memory_restart: "400M",   // pairing sockets can leak; restart before the host OOM-kills it
    restart_delay: 3000
  }]
};
