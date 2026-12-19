// TEMPORARY: measuring patches for the repeat runs. Removed before review.
import { readFileSync, writeFileSync } from 'node:fs';
const sub = (p: string, pairs: Array<[string, string]>) => {
  let s = readFileSync(p, 'utf8');
  for (const [a, b] of pairs) {
    if (s.split(a).length !== 2) throw new Error(`${p}: ${a}`);
    s = s.replace(a, () => b);
  }
  writeFileSync(p, s);
};
const VOICE = 'packages/server/test/voice-feedback-reconnect.test.ts';
const WAKE = 'packages/server/test/project-machine-lead-wake.test.ts';
const DRIVER = 'packages/workspaces-app/test/right-panel-browser-driver.ts';
const what = process.argv[2];
if (what === 'voice' || what === 'voice-forced') {
  sub(VOICE, [
    [
      '          note: session.note,\n',
      '          note: session.note,\n          ...{ posted: [...session.comments.values()].map((c) => !!c.posted), pending: session.pending },\n',
    ],
    [
      '    const outage = drawn.slice(before);\n',
      "    const outage = drawn.slice(before);\n    console.log('DRAWS', JSON.stringify(drawn.slice(before - 1)));\n",
    ],
  ]);
}
if (what === 'voice-forced') {
  // The create's answer reaches the page just after the test starts the stop.
  sub(VOICE, [
    [
      '    let mic: PcmCaptureOpts | null = null;\n',
      '    let mic: PcmCaptureOpts | null = null;\n    let answer = () => {};\n    const held = new Promise<void>((r) => { answer = r; });\n',
    ],
    [
      '            body: JSON.stringify(body),\n          }),\n',
      '            body: JSON.stringify(body),\n          }).then(async (r) => { await held; return r; }),\n',
    ],
    ['    const before = drawn.length;\n', '    const before = drawn.length;\n    answer();\n'],
  ]);
}
if (what === 'wake-forced') {
  // The writer's shell takes a tenth of a second to start.
  sub(WAKE, [["        'for i in $(seq 1 150)", "        '/bin/sleep 0.1; for i in $(seq 1 150)"]]);
}
if (what === 'wake-broken') {
  // A supervisor that takes any inbox with something in it.
  sub('infra/project-machine/lead.sh', [
    [
      'if [ "${size:-0}" -gt 0 ] && [ "$size" = "$inbox_size" ]; then',
      'if [ "${size:-0}" -gt 0 ]; then',
    ],
  ]);
}
if (what === 'panel' || what === 'panel-forced') {
  const n = what === 'panel' ? 40 : 8;
  sub(DRIVER, [
    ['      [430, 932],\n', ''],
    ["gave up after 200s'", "gave up after 800s'"],
    ['}, 200_000).unref();', '}, 800_000).unref();'],
    [
      '    const runs: SurfaceRun[] = [];\n',
      `    const runs: SurfaceRun[] = [];
    for (let i = 0; i < ${n}; i++) {
      const file = join(dir, \`more-\${i}.md\`);
      writeFileSync(file, \`# Saltmarsh signup \${i}\\n\\n\${LONG.join('\\n\\n')}\\n\`);
      const made = await post(\`/workspaces/\${ws}/docs\`, { docId: \`more-\${i}\`, type: 'markdown', sourceUrl: file });
      surfaces.push(['doc', \`\${base}/workspaces/\${ws}/docs/\${made.docId}\`, '#main']);
    }
`,
    ],
    [
      '        await sleep(100);\n        const scrolled = await read();\n',
      `        if (surface === 'doc') {
          const look = \`(() => { const t = document.querySelector('#main').textContent; return { last: t.includes('Line 60 of'), chars: t.trim().length, title: document.title, ms: Math.round(performance.now()) }; })()\`;
          const at = await cdp.evaluate(look);
          let later: unknown = null;
          if (!pageScrollers) later = await until('the doc drawn after all', async () => { const r = (await cdp.evaluate(look)) as { last: boolean }; return r.last ? r : null; }).catch(String);
          step(\`DOC scrollers=\${pageScrollers} at=\${JSON.stringify(at)} later=\${JSON.stringify(later)}\`);
        }
        await sleep(100);
        const scrolled = await read();
`,
    ],
  ]);
  if (what === 'panel-forced') {
    sub(DRIVER, [
      [
        "localStorage.setItem('feedback-user-name', 'Alice'); } catch {}`",
        "localStorage.setItem('feedback-user-name', 'Alice'); } catch {} IDBFactory.prototype.open = () => new EventTarget();`",
      ],
    ]);
  }
}
