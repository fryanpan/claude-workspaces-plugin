const p = Bun.spawn(['bun','test','--preload','./packages/server/test/zz-probe/pre.ts','--reporter=junit','--reporter-outfile=/tmp/j.xml',...['b','a','c','d'].map((x)=>`packages/server/test/zz-probe/${x}.test.ts`)],{stdout:'inherit',stderr:'inherit'});
await p.exited;
console.log(JSON.stringify(p.resourceUsage()), (p.resourceUsage()?.cpuTime.total)?.toString());
console.log(await Bun.file('/tmp/j.xml').text());
