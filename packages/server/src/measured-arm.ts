/** Measurement only, never merged: where a mock's comment scripts and its inline pictures go. */
const OURS = /<claude-feedback-widget[\s\S]*<\/script>(?=<\/body>)/;
const PICTURE = /(<img\b[^>]*?) src="(data:image\/[^"]+)"/g;

export function measuredArm(html: string): string {
  const early = /<title>Riverbend [a-z-]*early /.test(html);
  const last = /<title>Riverbend last /.test(html);
  if (!early && !last) return html;
  const ours = OURS.exec(html)?.[0];
  if (!ours) throw new Error('no embed at the end of the body');
  const now = ours.replace('data-cw-live', 'data-cw-live data-now');
  if (early) return html.replace(ours, () => '').replace(/<body>/, () => `<body>${now}`);
  let n = 0;
  const pictures: string[] = [];
  const page = html.replace(PICTURE, (_all, tag: string, data: string) => {
    pictures.push(`<script>cwPic(${n},"${data}")</script>`);
    return `${tag} data-cw-pic="${n++}"`;
  });
  const put =
    "<script>function cwPic(n,d){var i=document.querySelector('[data-cw-pic=\"'+n+'\"]');if(i)i.src=d}</script>";
  return page.replace(ours, () => now + put + pictures.join(''));
}
