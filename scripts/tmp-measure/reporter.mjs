import { writeFileSync } from 'node:fs';
export default class R {
  rows = [];
  onTestModuleEnd(m) {
    const d = m.diagnostic();
    this.rows.push({
      p: m.project.name,
      f: m.relativeModuleId,
      env: d.environmentSetupDuration,
      prep: d.prepareDuration,
      imp: d.collectDuration,
      setup: d.setupDuration,
      test: d.duration,
    });
  }
  onTestRunEnd() {
    const s = (k) => Math.round(this.rows.reduce((a, r) => a + r[k], 0));
    const m = process.cpuUsage();
    const out = [
      `vitest main process ${((m.user + m.system) / 1e6).toFixed(1)}s cpu`,
      `files ${this.rows.length} env ${s('env')} prep ${s('prep')} import ${s('imp')} setup ${s('setup')} test ${s('test')}`,
    ];
    for (const p of new Set(this.rows.map((r) => r.p))) {
      const q = this.rows.filter((r) => r.p === p);
      const t = (k) => Math.round(q.reduce((a, r) => a + r[k], 0));
      out.push(
        `  ${p} ${q.length}: env ${t('env')} prep ${t('prep')} import ${t('imp')} setup ${t('setup')} test ${t('test')}`,
      );
    }
    out.push('top by import+setup+test');
    for (const r of [...this.rows]
      .sort((a, b) => b.imp + b.setup + b.test - (a.imp + a.setup + a.test))
      .slice(0, 60))
      out.push(`  ${Math.round(r.test)}t ${Math.round(r.imp)}i ${Math.round(r.setup)}s ${r.f}`);
    console.log(`\n@@MEASURE\n${out.join('\n')}\n@@END`);
    writeFileSync(process.env.CW_ROWS ?? '/tmp/rows.json', JSON.stringify(this.rows));
  }
}
