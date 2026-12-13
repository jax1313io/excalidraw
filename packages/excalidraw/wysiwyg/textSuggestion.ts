import { KEYS, isRTL } from "@excalidraw/common";
import {
  getBoundTextMaxWidth,
  getContainerElement,
  isTextElement,
} from "@excalidraw/element";

import type { ExcalidrawElement } from "@excalidraw/element/types";

import { deburr } from "../deburr";
import { atom, editorJotaiStore } from "../editor-jotai";
import { t } from "../i18n";
import { getShortcutKey } from "../shortcut";

import type App from "../components/App";

/** Whether the text being edited shows a suggestion (for the hint). */
export const textSuggestionAtom = atom(false);

/** the shortest word worth suggesting */
const MIN_WORD_LENGTH = 3;
/** the shortest typed prefix a suggestion completes */
const MIN_PREFIX_LENGTH = 2;
/** longer than any word anyone types: bounds the work per keystroke */
const MAX_WORD_LENGTH = 100;
/** the suggestion's opacity, relative to its text's */
const SUGGESTION_OPACITY = 0.4;
/** the least room (in ems) a suggestion cut at its line's end is shown in */
const MIN_CUT_WIDTH = 2;

// letters, marks and numbers, joined by single hyphens, apostrophes,
// underscores or dots: "e-mail", "don't", "user_id", "Node.js"
const WORD = "[\\p{L}\\p{M}\\p{N}]+(?:[-'’_.][\\p{L}\\p{M}\\p{N}]+)*";
const WORD_RE = new RegExp(WORD, "gu");
const WORD_AT_END_RE = new RegExp(`${WORD}$`, "u");
const STARTS_WITH_WORD_CHAR_RE = /^[\p{L}\p{M}\p{N}]/u;
const HAS_UPPERCASE_RE = /\p{Lu}/u;

const codePointLength = (text: string) => Array.from(text).length;

/**
 * How many times each word is in the scene's texts, other than the one
 * being edited (so that what's being typed is never suggested back).
 */
export const collectSceneWords = (
  elements: readonly ExcalidrawElement[],
  editedElementId: ExcalidrawElement["id"],
) => {
  const words = new Map<string, number>();
  for (const element of elements) {
    if (
      element.isDeleted ||
      element.id === editedElementId ||
      !isTextElement(element)
    ) {
      continue;
    }
    for (const word of element.originalText.match(WORD_RE) ?? []) {
      if (codePointLength(word) >= MIN_WORD_LENGTH) {
        words.set(word, (words.get(word) ?? 0) + 1);
      }
    }
  }
  return words;
};

/**
 * The word the caret is at the end of: null inside a word, after a space or
 * punctuation, and with a selection.
 */
export const getWordBeforeCaret = (
  text: string,
  selectionStart: number,
  selectionEnd: number,
) => {
  if (selectionStart !== selectionEnd) {
    return null;
  }
  const caret = selectionStart;
  if (STARTS_WITH_WORD_CHAR_RE.test(text.slice(caret, caret + 2))) {
    return null;
  }
  const match = text
    .slice(Math.max(0, caret - MAX_WORD_LENGTH), caret)
    .match(WORD_AT_END_RE);
  if (!match) {
    return null;
  }
  return { start: caret - match[0].length, end: caret, word: match[0] };
};

type Candidate = { word: string; count: number; sameCase: boolean };

const isBetterCandidate = (a: Candidate, b: Candidate) =>
  a.sameCase !== b.sameCase
    ? a.sameCase
    : a.count !== b.count
    ? a.count > b.count
    : a.word.length !== b.word.length
    ? a.word.length < b.word.length
    : a.word < b.word;

/**
 * The scene's word that `prefix` starts, or null.
 *
 * Accents never matter, and case only does once the prefix has a capital in
 * it ("smart case"): "pos" finds "PostgreSQL", "POS" doesn't. The best is the
 * one in the case typed, then the most frequent, then the shortest, then
 * whichever sorts first (so that ties are stable).
 */
export const getCompletion = (
  words: ReadonlyMap<string, number>,
  prefix: string,
) => {
  if (codePointLength(prefix) < MIN_PREFIX_LENGTH) {
    return null;
  }
  const caseSensitive = HAS_UPPERCASE_RE.test(prefix);
  const fold = (text: string) =>
    caseSensitive ? deburr(text) : deburr(text).toLocaleLowerCase();
  const typed = fold(prefix);

  let best: Candidate | null = null;
  for (const [word, count] of words) {
    // (deburr keeps letters one for one, so the word's first
    // `prefix.length` code units are where the prefix would be)
    if (
      word.length > prefix.length &&
      fold(word.slice(0, prefix.length)) === typed
    ) {
      const candidate = { word, count, sameCase: word.startsWith(prefix) };
      if (!best || isBetterCandidate(candidate, best)) {
        best = candidate;
      }
    }
  }
  return best?.word ?? null;
};

// what lays out the editor's text, for the mirror that finds its caret
const MIRRORED_STYLES = [
  "boxSizing",
  "width",
  "fontFamily",
  "fontSize",
  "fontStyle",
  "fontWeight",
  "fontVariant",
  "fontStretch",
  "fontKerning",
  "fontFeatureSettings",
  "letterSpacing",
  "wordSpacing",
  "lineHeight",
  "textAlign",
  "textIndent",
  "textTransform",
  "whiteSpace",
  "wordBreak",
  "overflowWrap",
  "tabSize",
  "direction",
  "paddingTop",
  "paddingRight",
  "paddingBottom",
  "paddingLeft",
] as const;

/**
 * Where the caret at `offset` shows in the editor, in the editor's own px
 * (before its transform scales and rotates them).
 */
const measureCaret = (editable: HTMLTextAreaElement, offset: number) => {
  const ownerDocument = editable.ownerDocument;
  const style = ownerDocument.defaultView!.getComputedStyle(editable);
  const mirror = ownerDocument.createElement("div");
  for (const property of MIRRORED_STYLES) {
    mirror.style[property] = style[property];
  }
  Object.assign(mirror.style, {
    position: "absolute",
    top: 0,
    left: 0,
    visibility: "hidden",
  });
  mirror.textContent = editable.value.slice(0, offset);
  const marker = ownerDocument.createElement("span");
  marker.textContent = "​";
  mirror.append(marker);
  // next to the editor, so that it inherits what the editor does
  editable.before(mirror);
  try {
    return { x: marker.offsetLeft, y: marker.offsetTop };
  } finally {
    mirror.remove();
  }
};

/**
 * Suggests, while a text is edited, the rest of a word that's already in the
 * scene: faded, after the caret, in the text's own font. Tab takes it, and
 * every other key does what it always does.
 */
export const createTextSuggestion = ({
  app,
  editable,
  editorBox,
  editedElementId,
}: {
  app: App;
  editable: HTMLTextAreaElement;
  /** the editor's box, which the suggestion goes in too */
  editorBox: HTMLElement;
  editedElementId: ExcalidrawElement["id"];
}) => {
  const { ownerDocument, ownerWindow } = app;
  // other texts rarely change while one is edited: read once, when needed
  let words: Map<string, number> | null = null;
  // the suggestion shown, for the text as it was on the frame it was shown
  let shown: { word: string; start: number; end: number } | null = null;
  let composing = false;
  let frame: number | null = null;

  const suggestion = ownerDocument.createElement("div");
  suggestion.dataset.type = "wysiwyg-suggestion";
  suggestion.setAttribute("aria-hidden", "true");
  Object.assign(suggestion.style, {
    position: "absolute",
    // placed by its transform, as the editor is
    left: 0,
    top: 0,
    margin: 0,
    padding: 0,
    border: 0,
    display: "none",
    whiteSpace: "pre",
    pointerEvents: "none",
    transformOrigin: "0 0",
    // drawn as the editor's text is (see its styles)
    backfaceVisibility: "hidden",
    zIndex: "var(--zIndex-wysiwyg)",
  });
  // what's suggested, for screen readers: announced when it changes
  const status = ownerDocument.createElement("div");
  status.className = "visually-hidden";
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  status.setAttribute("aria-atomic", "true");
  // (before the editor, which goes in last: so it's drawn under it)
  editorBox.append(suggestion, status);

  const find = () => {
    const { value, selectionStart, selectionEnd } = editable;
    const token = composing
      ? null
      : getWordBeforeCaret(value, selectionStart, selectionEnd);
    if (!token) {
      return null;
    }
    const lineStart = value.lastIndexOf("\n", token.start - 1) + 1;
    const lineEnd = value.indexOf("\n", token.end);
    if (
      // it goes after the caret, so only where nothing follows on its line
      (lineEnd === -1 ? value.length : lineEnd) !== token.end ||
      // ...which is to the right only if the line runs left to right
      isRTL(value.slice(lineStart, token.end))
    ) {
      return null;
    }
    words ??= collectSceneWords(
      app.scene.getNonDeletedElements(),
      editedElementId,
    );
    const word = getCompletion(words, token.word);
    return word ? { word, start: token.start, end: token.end } : null;
  };

  const hide = () => {
    suggestion.style.display = "none";
    if (shown) {
      shown = null;
      status.textContent = "";
      editorJotaiStore.set(textSuggestionAtom, false);
    }
  };

  /** How far from the editor's left a line of a text that wraps may run. */
  const getLineEnd = () => {
    const width = parseFloat(editable.style.width);
    const element = app.scene.getElement(editedElementId);
    if (!element || !isTextElement(element)) {
      return width;
    }
    const container = getContainerElement(
      element,
      app.scene.getNonDeletedElementsMap(),
    );
    if (!container) {
      return width;
    }
    // a label's editor is only as wide as its text, which it's aligned
    // with in the container: the line runs to the container's (inner) edge
    const maxWidth = getBoundTextMaxWidth(container, element);
    const anchorRatio =
      element.textAlign === "center"
        ? 0.5
        : element.textAlign === "right"
        ? 1
        : 0;
    return maxWidth + (width - maxWidth) * anchorRatio;
  };

  const show = (next: NonNullable<ReturnType<typeof find>>) => {
    const caret = measureCaret(editable, next.end);
    suggestion.textContent = next.word.slice(next.end - next.start);
    Object.assign(suggestion.style, {
      display: "block",
      fontFamily: editable.style.fontFamily,
      fontSize: editable.style.fontSize,
      fontStyle: editable.style.fontStyle,
      fontWeight: editable.style.fontWeight,
      lineHeight: editable.style.lineHeight,
      color: editable.style.color,
      opacity: `${
        parseFloat(editable.style.opacity || "1") * SUGGESTION_OPACITY
      }`,
      transform: `${editable.style.transform} translate(${caret.x}px, ${caret.y}px)`,
      maxWidth: "",
      overflow: "",
      textOverflow: "",
    });
    // A text that wraps (a label, or one given a width) does so at its line's
    // end, which a suggestion would run past: it's cut there instead, as
    // Excalidraw cuts any text short (Tab still takes all of it, and the text
    // then wraps as it would). Where too little of it would show, there's
    // no suggestion. (A text that doesn't wrap grows with what's typed.)
    const room =
      editable.style.whiteSpace === "pre-wrap"
        ? getLineEnd() - caret.x
        : Infinity;
    if (suggestion.offsetWidth > room) {
      if (room < MIN_CUT_WIDTH * parseFloat(editable.style.fontSize)) {
        hide();
        return;
      }
      Object.assign(suggestion.style, {
        maxWidth: `${room}px`,
        overflow: "hidden",
        textOverflow: "ellipsis",
      });
    }
    if (next.word !== shown?.word) {
      status.textContent = `${next.word}. ${t("hints.acceptTextSuggestion", {
        shortcut: getShortcutKey("Tab"),
      })}`;
    }
    if (!shown) {
      editorJotaiStore.set(textSuggestionAtom, true);
    }
    shown = next;
  };

  const update = () => {
    frame = null;
    const next = editable.isConnected ? find() : null;
    if (next) {
      show(next);
    } else {
      hide();
    }
  };

  const scheduleUpdate = () => {
    if (frame === null) {
      frame = ownerWindow.requestAnimationFrame(update);
    }
  };

  /** Takes the suggestion on Tab: true if it did, handling the key. */
  const onKeyDown = (event: KeyboardEvent) => {
    if (
      !shown ||
      event.key !== KEYS.TAB ||
      event.shiftKey ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.isComposing ||
      event.keyCode === 229
    ) {
      return false;
    }
    // what to suggest for the text as it is now: taken only if it's still
    // the word shown (which is as the text was on the last frame)
    const next = find();
    if (!next || next.word !== shown.word) {
      scheduleUpdate();
      return false;
    }
    event.preventDefault();
    // the whole word, so that it goes in as it's written in the scene
    editable.setSelectionRange(next.start, next.end);
    // (as a command, so that the browser's undo takes it back, where
    // there's one: jsdom has none)
    if (!ownerDocument.execCommand?.("insertText", false, next.word)) {
      editable.setRangeText(next.word, next.start, next.end, "end");
      editable.dispatchEvent(new ownerWindow.Event("input"));
    }
    hide();
    return true;
  };

  const onCompositionStart = () => {
    composing = true;
    hide();
  };
  const onCompositionEnd = () => {
    composing = false;
    scheduleUpdate();
  };

  editable.setAttribute("aria-autocomplete", "inline");
  editable.addEventListener("keyup", scheduleUpdate);
  editable.addEventListener("pointerup", scheduleUpdate);
  editable.addEventListener("compositionstart", onCompositionStart);
  editable.addEventListener("compositionend", onCompositionEnd);

  return {
    /** Call when the text, the caret or the editor's place may have changed. */
    update: scheduleUpdate,
    onKeyDown,
    destroy: () => {
      if (frame !== null) {
        ownerWindow.cancelAnimationFrame(frame);
      }
      editable.removeEventListener("keyup", scheduleUpdate);
      editable.removeEventListener("pointerup", scheduleUpdate);
      editable.removeEventListener("compositionstart", onCompositionStart);
      editable.removeEventListener("compositionend", onCompositionEnd);
      suggestion.remove();
      status.remove();
      editorJotaiStore.set(textSuggestionAtom, false);
    },
  };
};
