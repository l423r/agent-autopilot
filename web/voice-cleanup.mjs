// Treat quotes and technical notation as opaque, even across sentence breaks.
// The editor sees placeholders only. The comparison sees the original bytes.
const quoted = /```[\s\S]*?(?:```|$)|`[^`]*(?:`|$)|«[^»]*(?:»|$)|"[^"]*(?:"|$)|“[^”]*(?:”|$)|'[^']*(?:'|$)|\$\([^)]*(?:\)|$)/gu;
// Start the compound-token scan only once per word, even on unbroken input.
const technical = /(?:https?:\/\/|www\.)\S+|(?:[@#\/\\$]|--?\w)[^\s,!?;]*|(?<![\p{L}\p{N}_])[\p{L}\p{N}_]+(?:[./:=+-][\p{L}\p{N}_-]+)+|\d+(?:,\d+)?%?|[a-zA-Z_][\w-]*/gu;
const unclear = /\[(?:неразборчиво|не слышно|шум|музыка|\?+)\]|\(неразборчиво\)|\?{3,}|\uFFFD+/giu;

const literal = new RegExp([quoted, unclear, technical].map(pattern => pattern.source).join('|'), 'giu');

function mask(source) {
  const values = [];
  const text = source.replace(literal, value => {
    if (/^[Ээ](?:-э)+$/u.test(value)) return value;
    values.push(value);
    return '\0' + (values.length - 1) + '\0';
  });
  return { text, restore: s => s.replace(/\0(\d+)\0/g, (_, i) => values[i]) };
}

// Only these contextual replacements may change the sequence of words.
function grammar(text) {
  return text.replace(/[ \t]+/g, ' ').replace(/ +([,!?;])/g, '$1')
    .replace(/^[Ээ](?:(?:-?э)+|м+)[ ,]+(?:ну,? +(?=для |по поводу |насчёт ))?/u, '')
    .replace(/^([Нн]ам|[Вв]ам|[Мм]не), э(?:э+|м+), (?=нужно |надо |можно )/u, '$1 ')
    .replace(/, э(?:э+|м+), /gu, ', ')
    .replace(/^[Нн]у, (?=для |по поводу |насчёт )/u, '')
    .replace(/^([Дд]ля [^,\s]+), значит, (?=нужно |надо |можно )/u, '$1 ')
    // After a number or identifier a repeated letter can be a unit («12 В в цепи»).
    .replace(/(^|(?<!\0) )(в|для|на|я|из|по) \2(?= )/giu, (pair, space, word) =>
      pair.endsWith(' ' + word.toLowerCase()) && (!space || word === word.toLowerCase()) ? space + word : pair)
    .replace(/^[Нн]ужно (нам|мне|вам) (?=[а-яё]+ть(?:ся)?(?: |$|[.!?]))/u, '$1 нужно ')
    .replace(/(^| )([Ээ]та) (кнопка|задача|ссылка|страница|команда|версия) должен(?= |$|[.!?])/gu, '$1$2 $3 должна')
    .replace(/(^| )([Ээ]ти) (файлы|отчёты|фото|снимки|задачи|изменения) готов[ао]?(?= к |$|[.!?])/gu, '$1$2 $3 готовы');
}

const capitalize = s => s.replace(/^[а-яё]/u, c => c.toUpperCase());
const question = /^(?:почему|зачем|можно ли|нужно ли) [^,!?]*[а-яё]$/iu;

function prepare(source) {
  const { text, restore } = mask(source);
  const words = capitalize(grammar(text));
  // «Не, эээ, отправляй» could be a correction or a prohibition.
  const ambiguous = /(^|\s)не,\s*э(?:э+|м+),/iu.test(text);
  return { text: question.test(words) ? words + '?' : words, restore, ambiguous };
}

function editSentence(masked) {
  const text = masked.text
    .replace(/(^| )([Нн]ужно|[Нн]адо|[Хх]очу|[Вв]ажно|[Пп]рошу) чтобы /gu, '$1$2, чтобы ')
    .replace(/(^| )значит что /gu, '$1значит, что ')
    .replace(/^([Ее]сли [^,]+) то /u, '$1, то ')
    .replace(/^([Сс]кажи|[Пп]роверь|[Пп]окажи|[Уу]точни) пожалуйста /u, '$1, пожалуйста, ')
    .replace(/^((?:[Пп]роверь|[Оо]ткрой|[Сс]охрани) [^,]+)(?<! и| а| но| не| только| уже| лишь) потом (?=отправь |покажи |закрой |проверь )/u, '$1. Потом ');
  return masked.restore(text);
}

// Compare in order, preserving case, punctuation in literals, decimals, signs,
// questions and emphasis. Permit a new question mark only on a clear question.
function comparable({ text, restore }) {
  return restore(text.replace(/\. Потом /gu, ' потом ')
    .replace(/, (?=чтобы |что |то |пожалуйста,? )|(?<=пожалуйста), /gu, ' '));
}

function* sentences(text) {
  const boundary = new RegExp(quoted.source + '|((?<![.!?…])[.!?…]+(?=\\s|$)|\\r?\\n+)', 'gu');
  let start = 0;
  for (const match of text.matchAll(boundary)) {
    if (!match[1]) continue;
    const end = match.index + match[0].length;
    yield [start, text.slice(start, end)];
    start = end;
  }
  if (start < text.length) yield [start, text.slice(start)];
}

// UTF-16 offsets into both versions for textarea selection and highlighting.
export function cleanupDictation(original, edit) {
  const fallback = { original, cleaned: original, uncertain: [], cleanupFailed: true };
  if (original.includes('\0') || original.length > 16384) return fallback;
  const uncertain = [];
  let cleaned = '';
  let previousEnd = 0;
  try {
    for (const [offset, part] of sentences(original)) {
      const source = part.trim();
      if (!source) continue;
      const originalStart = offset + part.indexOf(source);
      if (cleaned) cleaned += /[\r\n]/.test(original.slice(previousEnd, originalStart)) ? '\n' : ' ';
      const start = cleaned.length;
      const prepared = prepare(source);
      const candidate = edit ? edit(source) : editSentence(prepared);
      if (typeof candidate !== 'string' || !candidate.trim()) return fallback;
      if (prepared.ambiguous || comparable(prepared) !== comparable(mask(candidate))) {
        cleaned += source;
        uncertain.push({ start, end: cleaned.length, originalStart, originalEnd: originalStart + source.length, reason: 'conflict' });
      } else {
        cleaned += candidate;
        const markers = [...source.matchAll(unclear)];
        let i = 0;
        for (const match of candidate.matchAll(unclear)) {
          const index = originalStart + markers[i++].index;
          uncertain.push({ start: start + match.index, end: start + match.index + match[0].length,
            originalStart: index, originalEnd: index + match[0].length, reason: 'unclear' });
        }
      }
      previousEnd = originalStart + source.length;
    }
    return { original, cleaned, uncertain, cleanupFailed: false };
  } catch {
    return fallback;
  }
}
