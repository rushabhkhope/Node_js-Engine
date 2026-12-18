# Node.js event loop lab (Next.js)

[Node.js event loop lab](https://node-js-engine.vercel.app)

An interactive simulator of the Node.js runtime. Write Node.js code and watch the call stack,
process.nextTick and microtask queues, the event loop phases, the libuv thread pool and how
HTTP requests and fs calls flow through Node.

Next.js (app router, JavaScript, plain CSS). No database or environment variables needed.
https://node-js-engine.vercel.app

## Run locally

    npm install
    npm run dev        # http://localhost:3000

## Deploy

Vercel: push this folder to GitHub, then "Add New Project" on vercel.com and import it.
Or run `npx vercel` in this folder. Settings are detected automatically.
Any host that runs `npm run build` and `npm start` also works.

## Where things are

- `app/LabApp.js`   client component that renders the page and starts the lab
- `app/markup.js`   the page markup
- `app/globals.css` all styles
- `lib/lab.js`      the simulator engine (instrumenter, Promise runtime, event loop, libuv model)
                    and the interface code for the three tabs
