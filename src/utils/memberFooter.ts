// The closing of every YouTube description (12/13/2026): an invitation to become a channel member and the join
// link, in the language of that description. It is fixed text, never asked to Gemini: the translated descriptions
// are kept without it and it is added when they are shown, copied or written to their file.

export const MEMBER_JOIN_URL = 'https://www.youtube.com/channel/UCayIhjKhh0KFaJlzRIRkSZQ/join';

/** «Become a member today! 👇» in each language of the Etapa 11 (and the two a documentary can be made in) */
export const MEMBER_FOOTER_LINE: Record<string, string> = {
  en: 'Become a member today! 👇',
  es: '¡Hazte miembro hoy! 👇',
  pt: 'Torne-se membro hoje! 👇',
  ar: 'انضم كعضو اليوم! 👇',
  hi: 'आज ही सदस्य बनें! 👇',
  id: 'Jadilah anggota hari ini! 👇',
  ja: '今すぐメンバーになろう！👇',
  fr: "Devenez membre dès aujourd'hui ! 👇",
  de: 'Werde noch heute Mitglied! 👇',
  pl: 'Zostań członkiem już dziś! 👇',
  it: 'Diventa membro oggi stesso! 👇',
  zh: '立即加入會員！👇',
  ko: '오늘 바로 멤버십에 가입하세요! 👇',
  ru: 'Станьте спонсором канала уже сегодня! 👇',
  tr: 'Hemen bugün üye olun! 👇',
  vi: 'Trở thành hội viên ngay hôm nay! 👇',
  bn: 'আজই সদস্য হোন! 👇',
  ur: 'آج ہی ممبر بنیں! 👇',
  th: 'สมัครสมาชิกวันนี้เลย! 👇',
  ta: 'இன்றே உறுப்பினராகுங்கள்! 👇',
  te: 'ఈరోజే సభ్యులుగా చేరండి! 👇',
  uk: 'Станьте спонсором каналу вже сьогодні! 👇',
  fil: 'Maging miyembro ngayon! 👇',
};

const JOIN_URL_LINE = /^[⠀\s]*https?:\/\/(?:www\.)?youtube\.com\/channel\/UCayIhjKhh0KFaJlzRIRkSZQ\/join\/?[⠀\s]*$/i;
const isBlank = (l: string) => !l.replace(/[⠀\s]/g, '');

/** The description without its membership closing (the join link's line, its invitation above and the gap before). */
export function stripMemberFooter(text: string): string {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const at = lines.findIndex((l) => JOIN_URL_LINE.test(l));
  if (at === -1) return String(text || '').replace(/\r\n/g, '\n');
  let from = at;
  // The invitation is the line right above the link (it ends with the pointing hand)
  if (from > 0 && /👇[⠀\s]*$/.test(lines[from - 1])) from--;
  while (from > 0 && isBlank(lines[from - 1])) from--;
  const rest = lines.slice(at + 1);
  while (rest.length && isBlank(rest[0])) rest.shift();
  const kept = lines.slice(0, from);
  return (rest.length ? [...kept, ...(kept.length ? [''] : []), ...rest] : kept).join('\n');
}

/** The description with the membership closing of its language as its last two lines (once, never twice). */
export function withMemberFooter(text: string, langCode: string): string {
  const body = stripMemberFooter(text).replace(/[⠀\s]+$/, '');
  if (!body.trim()) return String(text || '');
  const line = MEMBER_FOOTER_LINE[String(langCode || '').toLowerCase()] || MEMBER_FOOTER_LINE.en;
  // The same blank line the description already uses (the braille blank keeps its gaps on YouTube)
  const gap = /\n⠀\n/.test(body) ? '⠀' : '';
  return `${body}\n${gap}\n${line}\n${MEMBER_JOIN_URL}`;
}
