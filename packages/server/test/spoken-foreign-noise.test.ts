/**
 * `foreignNoise` (`pause-gate.ts`): a short sound the listener tagged as
 * another language is dropped, and a longer turn is passed on, including a
 * sentence in a script written without spaces.
 */
import { describe, expect, it } from 'bun:test';
import { foreignNoise } from '../src/spoken-reply/pause-gate.ts';

const said = (text: string, language: string) => ({ text, final: true, language });

describe('foreignNoise', () => {
  it('drops a short sound tagged another language, in any script', () => {
    for (const [t, lang] of [
      ['嗯', 'zh'],
      ['はい', 'ja'],
      ['ครับ', 'th'],
      ['Ja.', 'sv'],
    ] as const) {
      expect(foreignNoise(said(t, lang), 'en')).toBe(true);
    }
  });

  it('passes on a sentence, including one in a script with no spaces', () => {
    for (const [t, lang] of [
      ['我们晚上吃什么？', 'zh'],
      ['Hast du den Schlüssel gesehen?', 'de'],
      ['ไปกินข้าวกันไหม', 'th'],
    ] as const) {
      expect(foreignNoise(said(t, lang), 'en')).toBe(false);
    }
  });

  it('never drops a turn in the speaker’s own language or one not yet final', () => {
    expect(foreignNoise(said('Ok.', 'en'), 'en')).toBe(false);
    expect(foreignNoise({ text: '嗯', final: false, language: 'zh' }, 'en')).toBe(false);
  });
});
