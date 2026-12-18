'use client';

import { useEffect } from 'react';
import markup from './markup';

// The page markup is rendered by React; the simulator and interface code in
// lib/lab.js attach to it once it is on screen.
export default function LabApp() {
  useEffect(() => {
    if (window.__labStarted) return;
    window.__labStarted = true;
    import('../lib/lab').then((m) => m.startLab());
  }, []);
  return <div id="labroot" dangerouslySetInnerHTML={{ __html: markup }} />;
}
