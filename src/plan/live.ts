import { prepareSpeechChannels } from "../text-normalize.js";
import { markdownSpeechLines } from "../text/voicelayer/markdown-to-speech.js";
import { breathingV1, toBreathingPieces } from "./index.js";
import { splitLongPieces, splitPauseSeconds } from "./breathing.js";

export interface LivePlanOptions {
  policy?: "whole" | "breathing" | "short-first" | "buffered";
  firstWords?: number;
  maxWords?: number;
  laterWords?: number;
  laterSeconds?: number;
  noSplitUnderSeconds?: number;
  minWords?: number;
  sentencePauseSeconds?: number;
  commaPauseSeconds?: number;
  colonPauseSeconds?: number;
  splitting?: "default" | "sentence";
}

export function predictLiveSeconds(text: string) {
  return Math.max(text.length * 0.0593, text.trim().split(/\s+/).length * 0.344);
}

function bufferedPlan(spoken: string, options: LivePlanOptions) {
  const threshold = options.noSplitUnderSeconds ?? 12;
  const requestedTarget = options.laterSeconds ?? (options.laterWords === undefined ? 13.5 : options.laterWords * 0.344);
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 60) throw new Error("Invalid no-split threshold");
  if (!Number.isFinite(requestedTarget) || requestedTarget < 8 || requestedTarget > 90) throw new Error("Invalid continuation duration");
  const maximum = 30;
  const target = Math.min(requestedTarget, maximum);
  if (predictLiveSeconds(spoken) <= Math.min(threshold, maximum)) return [{ text: spoken, padAfterSeconds: 0 }];
  const sentencePad = options.sentencePauseSeconds ?? 0.55;
  const commaPad = options.commaPauseSeconds ?? 0.22;
  const splitPad = splitPauseSeconds(commaPad);
  const cap = options.firstWords ?? 8;
  if (!Number.isInteger(cap) || cap < 1 || cap > 24) throw new Error("firstWords must be 1..24");
  const words = [...spoken.matchAll(/\S+/g)];
  const boundaries = new Map<number, { sentence: boolean; pad: number }>();
  for (const match of spoken.matchAll(/[.!?]["'”’)\]}»]*(?=\s|$)|[,;:—](?=\s|$)|\n+/g)) {
    const end = match[0].startsWith("\n") ? match.index : match.index + match[0].length;
    const prefix = spoken.slice(0, end).trimEnd();
    if (!prefix || /(?:\b(?:e\.g|i\.e|mr|mrs|ms|dr|prof|sr|jr|vs)|\b[A-Z])\.$/i.test(prefix)) continue;
    const paragraph = /^\s*\n[ \t]*\n/.test(spoken.slice(end)) || match[0].includes("\n\n");
    const prior = boundaries.get(prefix.length);
    if (prior && prior.pad >= Math.max(1, sentencePad)) continue;
    const sentence = paragraph || match[0].startsWith("\n") || /[.!?]/.test(match[0]);
    boundaries.set(prefix.length, { sentence, pad: paragraph ? Math.max(1, sentencePad) : sentence ? sentencePad :
      match[0] === ":" ? options.colonPauseSeconds ?? 0.35 : commaPad });
  }
  const natural = [...boundaries].map(([end, boundary]) => ({ end, ...boundary }));
  const count = (end: number) => {
    let low = 0, high = words.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (words[middle].index < end) low = middle + 1;
      else high = middle;
    }
    return low;
  };
  const opening = natural.find(boundary => count(boundary.end) >= 4 && count(boundary.end) <= 14);
  const conjunctions = words.flatMap((word, index) => index >= 4 &&
    /^(and|but|or|so|while|because|which|when|where|though|although|then)$/i.test(word[0])
      ? [{ end: spoken.slice(0, word.index).trimEnd().length, sentence: false, pad: splitPad }] : []);
  const fallback = [...natural.filter(boundary => count(boundary.end) >= 4 && count(boundary.end) <= 24), ...conjunctions.filter(boundary => count(boundary.end) <= 24)]
    .sort((a, b) => Math.abs(count(a.end) - cap) - Math.abs(count(b.end) - cap))[0];
  const wordCut = words[Math.min(Math.max(4, cap), words.length - 1)]?.index ?? spoken.length;
  let firstEnd = opening ?? fallback ?? { end: wordCut || spoken.length, sentence: false, pad: splitPad };
  if (predictLiveSeconds(spoken.slice(0, firstEnd.end)) > maximum) {
    firstEnd = { end: words.filter(word => word.index > 0 && predictLiveSeconds(spoken.slice(0, word.index)) <= maximum).at(-1)?.index ??
      Math.floor(maximum / 0.0593), sentence: false, pad: splitPad };
  }
  const result = [{ text: spoken.slice(0, firstEnd.end).trim(), padAfterSeconds: firstEnd.pad }];
  let start = firstEnd.end;
  while (spoken.slice(start).trim()) {
    const remaining = spoken.slice(start).trim();
    if (predictLiveSeconds(remaining) <= maximum) {
      const atTarget = natural.find(boundary => boundary.end > start && boundary.sentence &&
        predictLiveSeconds(spoken.slice(start, boundary.end).trim()) >= target);
      if (!atTarget || atTarget.end === spoken.length) {
        result.push({ text: remaining, padAfterSeconds: 0 });
        break;
      }
    }
    const available = natural.filter(boundary => boundary.end > start &&
      predictLiveSeconds(spoken.slice(start, boundary.end).trim()) <= maximum);
    const boundary = available.find(boundary => boundary.sentence && predictLiveSeconds(spoken.slice(start, boundary.end).trim()) >= target) ??
      available.filter(boundary => boundary.sentence).at(-1) ?? available.at(-1) ??
      conjunctions.filter(boundary => boundary.end > start && predictLiveSeconds(spoken.slice(start, boundary.end).trim()) <= maximum).at(-1);
    let end = boundary?.end;
    if (end === undefined) {
      end = words.filter(word => word.index > start && predictLiveSeconds(spoken.slice(start, word.index).trim()) <= maximum).at(-1)?.index;
      // A single oversized token has no word boundary; retain all characters in bounded slices.
      end ??= start + Math.floor(maximum / 0.0593);
    }
    result.push({ text: spoken.slice(start, end).trim(), padAfterSeconds: boundary?.pad ?? splitPad });
    start = end;
  }
  const tail = result.at(-1), previous = result.at(-2);
  if (result.length > 2 && tail && previous && predictLiveSeconds(tail.text) < target) {
    const separator = spoken.slice(0, spoken.length - tail.text.length).match(/\s*$/)?.[0] ?? "";
    const joined = previous.text + separator + tail.text;
    if (predictLiveSeconds(joined) <= maximum) {
      previous.text = joined;
      previous.padAfterSeconds = tail.padAfterSeconds;
      result.pop();
    }
  }
  result[result.length - 1].padAfterSeconds = 0;
  return result;
}

export function planLiveSpeech(text: string, format: "plain" | "markdown", options: LivePlanOptions = {}) {
  const plain = format === "markdown"
    ? markdownSpeechLines(text).filter(line => line.kind !== "code").map(line => line.text).join("\n")
    : text;
  const spoken = prepareSpeechChannels(plain).synthInput.trim();
  if (!/[\p{L}\p{N}]/u.test(spoken)) return [];
  if (options.policy === "whole") return [{ index: 0, text: spoken, padAfterSeconds: 0 }];
  if ((options.policy ?? "buffered") === "buffered") {
    return bufferedPlan(spoken, options).map((piece, index) => ({ index, ...piece }));
  }
  const comma = options.commaPauseSeconds ?? 0.22;
  const pad = splitPauseSeconds(comma);
  const firstWords = options.firstWords ?? 8;
  const maxWords = options.maxWords ?? 24;
  const minWords = options.minWords ?? 3;
  if (!Number.isInteger(firstWords) || firstWords < 1 || firstWords > 24) throw new Error("firstWords must be 1..24");
  if (!Number.isInteger(maxWords) || maxWords < 10 || maxWords > 24) throw new Error("maxWords must be 10..24");
  if (!Number.isInteger(minWords) || minWords < 1 || minWords > 3) throw new Error("minWords must be 1..3");
  let pieces = splitLongPieces(toBreathingPieces(breathingV1(spoken,
    options.sentencePauseSeconds ?? 0.55,
    options.splitting === "sentence" ? 0 : comma,
    options.splitting === "sentence" ? 0 : options.colonPauseSeconds ?? 0.35)), pad, maxWords);
  if (minWords > 1) {
    const merged: typeof pieces = [];
    for (const piece of pieces) {
      const previous = merged.at(-1);
      if (previous && !/[.!?]["'”’)\]}»]*$/.test(previous.text) &&
          (piece.text.split(/\s+/).length < minWords || previous.text.split(/\s+/).length < minWords)) {
        previous.text += ` ${piece.text}`;
        previous.padAfterSeconds = piece.padAfterSeconds;
      } else merged.push({ ...piece });
    }
    pieces = splitLongPieces(merged, pad, maxWords);
  }
  const policy = options.policy ?? "buffered";
  const first = pieces[0];
  if (policy === "short-first" && first) {
    const words = [...first.text.matchAll(/\S+/g)];
    if (words.length > firstWords) {
      const openingWords = Math.min(firstWords, Math.max(1, words.length - minWords));
      const cut = words[openingWords].index;
      pieces = [
        { text: first.text.slice(0, cut).trim(), padAfterSeconds: pad },
        { text: first.text.slice(cut).trim(), padAfterSeconds: first.padAfterSeconds },
        ...pieces.slice(1),
      ];
    }
  }
  return pieces.map((piece, index) => ({ index, ...piece }));
}
