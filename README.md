# Dominoes (Straight chain)

This project is a clean rebuild:
- **No L-turn rule**
- **No next row / wrap**
- Chain always renders as **one straight line** (client auto-scales to fit)
- Doubles render vertically
- 7 tiles each
- First move must be **[6|6]**
- Draw = 1 tile at a time
- Teams mode supported (optional)

## Run locally (Windows / Mac / Linux)

1) Install Node.js (LTS)
2) In this folder, run:

```bash
npm install
npm start
```

Open: http://localhost:3000

## Play with a friend on your Wi‑Fi
- Run the server on your PC
- Find your local IP (Windows: `ipconfig`)
- Friend opens: `http://YOUR_IP:3000`

## Notes about caching
This project registers a Service Worker for offline caching. If you edit files:
- bump `CACHE_NAME` in `public/sw.js` OR
- remove the SW registration in `public/index.html`.
