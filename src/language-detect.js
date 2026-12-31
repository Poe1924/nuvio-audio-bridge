'use strict';

/**
 * Rough language detection from stream titles and names.
 * Used only when a provider is set to "auto".
 */
const RULES = [
  [/portugu[eê]s[\s._-]*(do[\s._-]*)?brasil|portuguese[\s._-]*(brazil|br)|pt[-_\s]?br|dublado|dublagem/i, 'pt-BR'],
  [/pt[-_\s]?pt|portugu[eê]s[\s._-]*(de[\s._-]*)?portugal|european portuguese/i, 'pt-PT'],
  [/\bpt\b|\bpor\b|portugu[eê]s|portuguese/i, 'pt'],
  [/es[-_\s]?419|latino|latinoam[eé]rica|spanish[\s._-]*(latam|latin)/i, 'es-419'],
  [/es[-_\s]?es|castellano|spanish[\s._-]*spain|espa[nñ]a/i, 'es-ES'],
  [/\bes\b|\bspa\b|spanish|espa[nñ]ol/i, 'es'],
  [/\bfr\b|\bfre\b|\bfra\b|french|fran[cç]ais|francais|vostfr/i, 'fr'],
  [/\bde\b|\bger\b|\bdeu\b|german|deutsch/i, 'de'],
  [/\bit\b|\bita\b|italian|italiano/i, 'it'],
  [/\bja\b|\bjpn\b|japanese|japon[eê]s/i, 'ja'],
  [/\bko\b|\bkor\b|korean|coreano/i, 'ko'],
  [/\bzh\b|\bchi\b|chinese|mandarin|cantonese|中文/i, 'zh'],
  [/\bhi\b|\bhin\b|hindi/i, 'hi'],
  [/\bar\b|\bara\b|arabic|العربية/i, 'ar'],
  [/\bru\b|\brus\b|russian|русский/i, 'ru'],
  [/\btr\b|\btur\b|turkish|t[uü]rk[cç]e/i, 'tr'],
  [/\bpl\b|\bpol\b|polish|polski/i, 'pl'],
  [/\bnl\b|\bdut\b|dutch|nederlands/i, 'nl'],
  [/\bid\b|\bind\b|indonesian|bahasa/i, 'id'],
  [/\bth\b|\btha\b|thai/i, 'th'],
  [/\bvi\b|\bvie\b|vietnamese/i, 'vi'],
  [/\bsv\b|\bswe\b|swedish|svenska/i, 'sv'],
  [/\buk\b|\bukr\b|ukrainian/i, 'uk'],
  [/\bro\b|\brum\b|romanian/i, 'ro'],
  [/\bcs\b|\bcze\b|czech/i, 'cs'],
  [/\bel\b|\bgre\b|greek/i, 'el'],
  [/\bhe\b|\bheb\b|hebrew/i, 'he'],
  [/\bhu\b|\bhun\b|hungarian/i, 'hu'],
  [/\bda\b|\bdan\b|danish/i, 'da'],
  [/\bfi\b|\bfin\b|finnish/i, 'fi'],
  [/\bno\b|\bnor\b|norwegian/i, 'no'],
  [/\bms\b|\bmay\b|malay/i, 'ms'],
  [/\bta\b|\btam\b|tamil/i, 'ta'],
  [/\bte\b|\btel\b|telugu/i, 'te'],
  [/\bbn\b|\bben\b|bengali/i, 'bn'],
  [/\bfa\b|\bper\b|persian|farsi/i, 'fa'],
  [/\bur\b|\burd\b|urdu/i, 'ur'],
  [/\bfil\b|tagalog|filipino/i, 'fil'],
  [/\bmult[iy][\s._-]*audio\b|\bdual[\s._-]*audio\b/i, ''],
];

/**
 * @param {string} text
 * @returns {string} language code such as "pt-BR", or "" when nothing matches.
 */
function detectLanguage(text) {
  const value = String(text == null ? '' : text);
  if (!value) return '';
  for (const [pattern, code] of RULES) {
    if (pattern.test(value)) return code;
  }
  return '';
}

module.exports = { detectLanguage };
