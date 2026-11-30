import { REDACTED, redactPromptInjection } from './text.js';

/**
 * A small language model a user trains on their own documents: an n-gram
 * model with interpolated Kneser–Ney smoothing. It learns which words follow
 * which in the documents it is given, so it can suggest the next word and
 * report how well it predicts sentences it never saw. It runs in-process,
 * needs no network and no third-party weights, and only ever knows the words
 * of its owner's documents.
 */

/** Context lengths a model can be built with: an order-n model looks at the previous n-1 words. */
export const MIN_ORDER = 2;
export const MAX_ORDER = 5;
export const DEFAULT_ORDER = 3;

/** The fixed interpolated Kneser–Ney discount, close to the value usually estimated from data. */
const DISCOUNT = 0.75;

/** Every tenth sentence is held out of training to measure the model on text it never saw. */
const HOLD_OUT_EVERY = 10;

/** Ids of the markers for an unseen word, the start and the end of a sentence. */
const UNKNOWN = 0;
const START = 1;
const END = 2;
const MARKERS = ['<unk>', '<s>', '</s>'];

/** Splits text into sentences: after a full stop, question or exclamation mark, or at a line break. */
const SENTENCE_BREAK = /(?<=[.!?])\s+|\r?\n+/;

/**
 * A word: letters and digits, joined by the punctuation found inside amounts,
 * dates, times, emails and contractions, with an optional currency sign
 * before it or percent sign after it.
 */
const WORD = /[$£€¥]?[\p{L}\p{N}]+(?:['’.,:/@&+-][\p{L}\p{N}]+)*%?/gu;

/** A model request that cannot be carried out. Its message is safe to show to the model's owner. */
export class LanguageModelError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LanguageModelError';
  }
}

/** How well a model predicts sentences held out of its training. */
export interface Evaluation {
  /** Held-out sentences. */
  sentences: number;
  /** Words in the held-out sentences. */
  words: number;
  /**
   * The number of words the model was, on average, choosing between at each
   * step, counting the end of each sentence: lower is better.
   */
  perplexity: number;
  /** Share of held-out words the model had never seen, from 0 to 1. */
  unseenWordRate: number;
}

export interface TrainingReport {
  /** Documents the model learned from. */
  documents: number;
  /** Sentences and words learned from, including those held out to measure the model. */
  sentences: number;
  words: number;
  /** Distinct words the model knows, ignoring case. */
  vocabulary: number;
  /** Distinct sequences of the model's full context length, ending with a word or the end of a sentence. */
  ngrams: number;
  /** Measured on every tenth sentence, or `null` when there were fewer than ten sentences. */
  evaluation: Evaluation | null;
  durationMs: number;
}

export interface Prediction {
  /** The word as it is most often written in the documents. */
  word: string;
  probability: number;
}

export interface Predictions {
  /** `next` suggests the word after the text; `complete` finishes the word the text ends with. */
  mode: 'next' | 'complete';
  words: Prediction[];
}

/** A trained model as it is stored: word forms by id, then each order's rows of ids and counts. */
interface Artifact {
  version: 1;
  order: number;
  words: string[];
  levels: number[][];
}

interface Span {
  start: number;
  end: number;
  /** Sum of the counts in the span. */
  total: number;
  /** Distinct words in the span. */
  types: number;
}

/** Words match whatever their case, and a curly apostrophe matches a straight one. */
function keyOf(word: string): string {
  return word.toLowerCase().replace(/’/g, "'");
}

function round(value: number, places: number): number {
  const scale = 10 ** places;
  return Math.round(value * scale) / scale;
}

/**
 * The sentences a model learns from, as lists of words. Instruction-like
 * passages and links are redacted first, and the text either side of a
 * redaction is kept apart, so a model can never learn to suggest them.
 */
export function trainingSentences(text: string): string[][] {
  return redactPromptInjection(text)
    .split(SENTENCE_BREAK)
    .flatMap((sentence) => sentence.split(REDACTED))
    .map((piece) => piece.match(WORD) ?? [])
    .filter((words) => words.length > 0);
}

/** Assigns ids to words in order of first appearance and remembers how each is written. */
class Vocabulary {
  private readonly ids = new Map<string, number>();
  private readonly forms: Map<string, number>[] = [];

  idOf(word: string): number {
    const key = keyOf(word);
    let id = this.ids.get(key);
    if (id === undefined) {
      id = MARKERS.length + this.forms.length;
      this.ids.set(key, id);
      this.forms.push(new Map());
    }
    const forms = this.forms[id - MARKERS.length];
    forms.set(word, (forms.get(word) ?? 0) + 1);
    return id;
  }

  /** Every word by id, as it is most often written; a tie goes to the form seen first. */
  words(): string[] {
    const words = this.forms.map((forms) => {
      let best = '';
      let bestCount = 0;
      for (const [form, count] of forms) {
        if (count > bestCount) {
          best = form;
          bestCount = count;
        }
      }
      return best;
    });
    return [...MARKERS, ...words];
  }
}

/** Sorts a level's counts by their ids and flattens them into rows of ids followed by the count. */
function flatten(counts: Map<string, number>, order: number, width: number): number[] {
  const rows: number[] = [];
  for (const key of [...counts.keys()].sort()) {
    for (let column = 0; column < order; column += 1) {
      rows.push(parseInt(key.slice(column * width, (column + 1) * width), 36));
    }
    rows.push(counts.get(key) as number);
  }
  return rows;
}

/**
 * Counts n-grams of every order up to `order`. The highest order keeps how
 * often each sequence occurred. Lower orders keep Kneser–Ney continuation
 * counts: how many distinct words came before each sequence, which is what
 * a lower order is used to predict, since it only matters when the longer
 * context is new. A sequence that starts a sentence has nothing before it,
 * so it keeps how often it occurred instead.
 *
 * Ids are written as fixed-width base-36 strings, so that sorting the keys
 * sorts the n-grams by their ids.
 */
function countLevels(sentences: number[][], order: number, size: number): number[][] {
  const width = (size - 1).toString(36).length;
  const code = (id: number) => id.toString(36).padStart(width, '0');
  const start = code(START);
  let counts = new Map<string, number>();
  for (const sentence of sentences) {
    const codes = [...Array<number>(order - 1).fill(START), ...sentence, END].map(code);
    for (let end = order; end <= codes.length; end += 1) {
      const key = codes.slice(end - order, end).join('');
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  const levels: number[][] = [];
  for (let level = order; level >= 1; level -= 1) {
    levels[level - 1] = flatten(counts, level, width);
    if (level > 1) {
      const lower = new Map<string, number>();
      for (const [key, count] of counts) {
        const suffix = key.slice(width);
        lower.set(suffix, (lower.get(suffix) ?? 0) + (suffix.startsWith(start) ? count : 1));
      }
      counts = lower;
    }
  }
  return levels;
}

/** Builds a model's artifact from the sentences it learns. */
function build(sentences: string[][], order: number): Artifact {
  const vocabulary = new Vocabulary();
  const encoded = sentences.map((sentence) => sentence.map((word) => vocabulary.idOf(word)));
  const words = vocabulary.words();
  return { version: 1, order, words, levels: countLevels(encoded, order, words.length) };
}

/** One order of a model: rows of `order` word ids and a count, sorted by their ids. */
class Level {
  private readonly rows: Uint32Array;
  private readonly stride: number;
  /** Running totals of the counts, so that a span's total is one subtraction. */
  private readonly totals: Float64Array;
  private readonly size: number;

  constructor(
    readonly order: number,
    rows: number[],
  ) {
    this.rows = Uint32Array.from(rows);
    this.stride = order + 1;
    this.size = rows.length / this.stride;
    this.totals = new Float64Array(this.size + 1);
    for (let row = 0; row < this.size; row += 1) {
      this.totals[row + 1] = this.totals[row] + this.countAt(row);
    }
  }

  private idAt(row: number, column: number): number {
    return this.rows[row * this.stride + column];
  }

  private countAt(row: number): number {
    return this.rows[row * this.stride + this.order];
  }

  private compare(row: number, context: number[]): number {
    for (let column = 0; column < context.length; column += 1) {
      const difference = this.idAt(row, column) - context[column];
      if (difference !== 0) {
        return difference;
      }
    }
    return 0;
  }

  /** The first row that does not sort before the context or, with `after`, after it. */
  private bound(context: number[], after: boolean): number {
    let low = 0;
    let high = this.size;
    while (low < high) {
      const middle = (low + high) >>> 1;
      const difference = this.compare(middle, context);
      if (difference < 0 || (after && difference === 0)) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    return low;
  }

  /** The rows that continue a context of `order - 1` ids. */
  span(context: number[]): Span {
    const start = this.bound(context, false);
    const end = this.bound(context, true);
    return { start, end, total: this.totals[end] - this.totals[start], types: end - start };
  }

  /** How often `word` followed the span's context. */
  count(span: Span, word: number): number {
    let low = span.start;
    let high = span.end;
    while (low < high) {
      const middle = (low + high) >>> 1;
      const id = this.idAt(middle, this.order - 1);
      if (id === word) {
        return this.countAt(middle);
      }
      if (id < word) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    return 0;
  }

  forEach(span: Span, visit: (word: number, count: number) => void): void {
    for (let row = span.start; row < span.end; row += 1) {
      visit(this.idAt(row, this.order - 1), this.countAt(row));
    }
  }
}

/** A trained model, loaded to predict words or to be measured. */
export class LanguageModel {
  readonly order: number;
  private readonly words: string[];
  private readonly keys: string[];
  private readonly ids = new Map<string, number>();
  private readonly levels: Level[];

  constructor(artifact: Artifact) {
    this.order = artifact.order;
    this.words = artifact.words;
    this.keys = artifact.words.map(keyOf);
    for (let id = MARKERS.length; id < this.words.length; id += 1) {
      this.ids.set(this.keys[id], id);
    }
    this.levels = artifact.levels.map((rows, index) => new Level(index + 1, rows));
  }

  /** Loads a model from the artifact `trainLanguageModel` produced. */
  static fromArtifact(artifact: string): LanguageModel {
    return new LanguageModel(JSON.parse(artifact) as Artifact);
  }

  private idOf(word: string): number {
    return this.ids.get(keyOf(word)) ?? UNKNOWN;
  }

  /** The `order - 1` ids before the next word, padded with sentence starts. */
  private historyOf(previous: number[]): number[] {
    return [...Array<number>(this.order - 1).fill(START), ...previous].slice(previous.length);
  }

  /** The interpolated Kneser–Ney probability of `word` after `history`. */
  private probability(history: number[], word: number): number {
    let probability = 1 / (this.words.length - 1);
    for (const level of this.levels) {
      const span = level.span(history.slice(history.length - level.order + 1));
      if (span.total > 0) {
        const discounted = Math.max(level.count(span, word) - DISCOUNT, 0);
        probability = (discounted + DISCOUNT * span.types * probability) / span.total;
      }
    }
    return probability;
  }

  /** The probability of every id after `history`; they sum to 1. */
  private probabilities(history: number[]): Float64Array {
    const probabilities = new Float64Array(this.words.length).fill(1 / (this.words.length - 1));
    probabilities[START] = 0;
    for (const level of this.levels) {
      const span = level.span(history.slice(history.length - level.order + 1));
      if (span.total > 0) {
        const weight = (DISCOUNT * span.types) / span.total;
        for (let id = 0; id < probabilities.length; id += 1) {
          probabilities[id] *= weight;
        }
        level.forEach(span, (word, count) => {
          probabilities[word] += (count - DISCOUNT) / span.total;
        });
      }
    }
    return probabilities;
  }

  /**
   * The probability of each word following `previous`, including `</s>` for
   * the end of the sentence and `<unk>` for a word the model never saw.
   */
  distribution(previous: string[]): Map<string, number> {
    const probabilities = this.probabilities(this.historyOf(previous.map((word) => this.idOf(word))));
    const distribution = new Map<string, number>();
    probabilities.forEach((probability, id) => {
      if (id !== START) {
        distribution.set(this.words[id], probability);
      }
    });
    return distribution;
  }

  /** Measures how well the model predicts sentences it was not trained on. */
  evaluate(sentences: string[][]): Evaluation {
    let logProbability = 0;
    let words = 0;
    let unseen = 0;
    for (const sentence of sentences) {
      const ids = sentence.map((word) => this.idOf(word));
      let history = this.historyOf([]);
      for (const id of [...ids, END]) {
        logProbability += Math.log(this.probability(history, id));
        history = [...history.slice(1), id];
      }
      words += ids.length;
      unseen += ids.filter((id) => id === UNKNOWN).length;
    }
    return {
      sentences: sentences.length,
      words,
      perplexity: round(Math.exp(-logProbability / (words + sentences.length)), 1),
      unseenWordRate: round(unseen / words, 4),
    };
  }

  /**
   * Suggests the most likely words to follow `text`, from the start of its
   * last sentence. When the text ends partway through a word, suggests words
   * that complete it instead, with probabilities among those words. The text
   * is redacted like training text, so a redaction starts a new context.
   */
  predict(text: string, limit = 5): Predictions {
    const sentences = redactPromptInjection(text).split(SENTENCE_BREAK);
    let context = sentences[sentences.length - 1].split(REDACTED).pop() as string;
    if (/[.!?]$/.test(context)) {
      context = '';
    }
    const typed = context.match(WORD) ?? [];
    const mode = typed.length > 0 && /[\p{L}\p{N}]$/u.test(context) ? 'complete' : 'next';
    const prefix = mode === 'complete' ? keyOf(typed.pop() as string) : '';
    const probabilities = this.probabilities(this.historyOf(typed.map((word) => this.idOf(word))));
    const candidates: number[] = [];
    let total = 0;
    for (let id = MARKERS.length; id < this.words.length; id += 1) {
      if (this.keys[id].startsWith(prefix)) {
        candidates.push(id);
        total += probabilities[id];
      }
    }
    const scale = mode === 'complete' ? total : 1;
    return {
      mode,
      words: candidates
        .sort((a, b) => probabilities[b] - probabilities[a] || a - b)
        .slice(0, limit)
        .map((id) => ({ word: this.words[id], probability: round(probabilities[id] / scale, 4) })),
    };
  }
}

/**
 * Trains a model of the given order on the texts, in order. Every tenth
 * sentence is first held out to measure a model trained on the rest; the
 * model returned learns from every sentence. Throws a `LanguageModelError`
 * when the texts hold more than `maxWords` words, or none at all.
 */
export function trainLanguageModel(
  texts: string[],
  order: number,
  maxWords: number,
): { artifact: string; report: TrainingReport } {
  const started = performance.now();
  const sentences: string[][] = [];
  let words = 0;
  for (const text of texts) {
    for (const sentence of trainingSentences(text)) {
      words += sentence.length;
      if (words > maxWords) {
        throw new LanguageModelError(
          `These documents hold more than ${maxWords.toLocaleString('en')} words, the most a model can learn from. Choose fewer categories or remove some documents.`,
        );
      }
      sentences.push(sentence);
    }
  }
  if (words === 0) {
    throw new LanguageModelError('These documents have no words a model can learn from.');
  }
  const heldOut = (_: string[], index: number) => index % HOLD_OUT_EVERY === HOLD_OUT_EVERY - 1;
  const test = sentences.filter(heldOut);
  const evaluation =
    test.length > 0
      ? new LanguageModel(build(sentences.filter((sentence, index) => !heldOut(sentence, index)), order)).evaluate(test)
      : null;
  const artifact = build(sentences, order);
  return {
    artifact: JSON.stringify(artifact),
    report: {
      documents: texts.length,
      sentences: sentences.length,
      words,
      vocabulary: artifact.words.length - MARKERS.length,
      ngrams: artifact.levels[order - 1].length / (order + 1),
      evaluation,
      durationMs: Math.round(performance.now() - started),
    },
  };
}
