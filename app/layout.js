import './globals.css';

export const metadata = {
  title: 'Node.js event loop lab',
  description: 'Write Node.js code and watch the call stack, nextTick and microtask queues, event loop phases, libuv thread pool and HTTP request flow step by step.'
};

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:wght@600;700&family=IBM+Plex+Mono:wght@400;500;600&family=IBM+Plex+Sans:wght@400;500;600&display=swap" />
      </head>
      <body>{children}</body>
    </html>
  );
}
