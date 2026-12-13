import { KEYS } from "@excalidraw/common";

import type { ExcalidrawTextElement } from "@excalidraw/element/types";

import { Excalidraw } from "../index";
import { API } from "../tests/helpers/api";
import { Keyboard, Pointer, UI } from "../tests/helpers/ui";
import { getTextEditor, updateTextEditor } from "../tests/queries/dom";
import {
  fireEvent,
  render,
  unmountComponent,
  waitFor,
} from "../tests/test-utils";

import {
  collectSceneWords,
  getCompletion,
  getWordBeforeCaret,
} from "./textSuggestion";

const { h } = window;

unmountComponent();

const mouse = new Pointer("mouse");

const nextFrame = () =>
  new Promise((resolve) => requestAnimationFrame(resolve));

describe("collectSceneWords", () => {
  const text = (id: string, text: string, isDeleted = false) =>
    API.createElement({ type: "text", id, text, isDeleted });

  it("counts the words of the other texts", () => {
    const words = collectSceneWords(
      [
        text("a", "PostgreSQL replica"),
        text("b", "PostgreSQL, PostHog!"),
        text("edited", "Postmark"),
        text("deleted", "Postfix", true),
        API.createElement({ type: "rectangle" }),
      ],
      "edited",
    );

    expect(Object.fromEntries(words)).toEqual({
      PostgreSQL: 2,
      replica: 1,
      PostHog: 1,
    });
  });

  it("joins words on single punctuation, and skips short ones", () => {
    const words = collectSceneWords(
      [text("a", "Node.js e-mail don't user_id, an ok -- go-")],
      "edited",
    );

    expect([...words.keys()]).toEqual([
      "Node.js",
      "e-mail",
      "don't",
      "user_id",
    ]);
  });

  it("counts letters, not code units, against the shortest length", () => {
    expect([
      ...collectSceneWords([text("a", "𠀀𠀁 日本語")], "x").keys(),
    ]).toEqual(["日本語"]);
  });
});

describe("getWordBeforeCaret", () => {
  it("is the word the caret is at the end of", () => {
    expect(getWordBeforeCaret("Auth via Pos", 12, 12)).toEqual({
      start: 9,
      end: 12,
      word: "Pos",
    });
    expect(getWordBeforeCaret("Pos\nreplica", 3, 3)?.word).toBe("Pos");
  });

  it("is nothing inside a word, after one, or with a selection", () => {
    expect(getWordBeforeCaret("Postgres", 3, 3)).toBe(null);
    expect(getWordBeforeCaret("Pos ", 4, 4)).toBe(null);
    expect(getWordBeforeCaret("Pos", 0, 3)).toBe(null);
  });
});

describe("getCompletion", () => {
  const words = new Map([
    ["PostgreSQL", 2],
    ["PostHog", 1],
    ["Postmark", 1],
    ["posts", 1],
    ["Zürich", 1],
  ]);

  it("is the most frequent word the prefix starts", () => {
    expect(getCompletion(words, "Pos")).toBe("PostgreSQL");
    expect(getCompletion(words, "PostH")).toBe("PostHog");
  });

  it("prefers the case typed, and minds case only once there's a capital", () => {
    expect(getCompletion(words, "pos")).toBe("posts");
    expect(getCompletion(words, "POS")).toBe(null);
  });

  it("ignores accents", () => {
    expect(getCompletion(words, "zur")).toBe("Zürich");
    expect(getCompletion(words, "Zur")).toBe("Zürich");
  });

  it("breaks ties on the shorter word, then on sort order", () => {
    expect(
      getCompletion(
        new Map([
          ["Postmark", 1],
          ["PostHog", 1],
        ]),
        "Pos",
      ),
    ).toBe("PostHog");
    expect(
      getCompletion(
        new Map([
          ["Postbox", 1],
          ["PostHog", 1],
        ]),
        "Pos",
      ),
    ).toBe("PostHog");
  });

  it("needs two letters, and a word longer than them", () => {
    expect(getCompletion(words, "P")).toBe(null);
    expect(getCompletion(words, "PostHog")).toBe(null);
  });
});

describe("text suggestions", () => {
  const suggestion = () =>
    document.querySelector<HTMLElement>('[data-type="wysiwyg-suggestion"]');
  const isShown = () => suggestion()?.style.display === "block";
  const hint = () =>
    h.app.ownerDocument.querySelector(".HintViewer")?.textContent ?? "";

  beforeEach(async () => {
    await render(<Excalidraw handleKeyboardGlobally={true} />);
    API.setElements([
      API.createElement({ type: "text", text: "PostgreSQL replica" }),
      API.createElement({ type: "text", text: "PostgreSQL", y: 100 }),
      API.createElement({ type: "text", text: "PostHog", y: 200 }),
    ]);
  });

  const editNewText = async () => {
    UI.clickTool("text");
    mouse.clickAt(500, 500);
    return getTextEditor();
  };

  it("suggests the rest of a word on the canvas", async () => {
    const editor = await editNewText();
    updateTextEditor(editor, "Pos");

    await waitFor(() => expect(isShown()).toBe(true));
    expect(suggestion()!.textContent).toBe("tgreSQL");
    expect(editor.getAttribute("aria-autocomplete")).toBe("inline");
    expect(
      h.app.ownerDocument.querySelector(
        ".excalidraw-textEditorContainer [role=status]",
      )?.textContent,
    ).toBe("PostgreSQL. Tab to accept the suggestion");
    await waitFor(() =>
      expect(hint()).toContain("Tab to accept the suggestion"),
    );
  });

  it("announces a suggestion once, not on every keystroke", async () => {
    const editor = await editNewText();
    const status = () =>
      h.app.ownerDocument.querySelector(
        ".excalidraw-textEditorContainer [role=status]",
      )!;
    updateTextEditor(editor, "Pos");
    await waitFor(() => expect(isShown()).toBe(true));
    const announcement = status().firstChild;

    // the same suggestion
    updateTextEditor(editor, "Post");
    await nextFrame();
    expect(suggestion()!.textContent).toBe("greSQL");
    expect(status().firstChild).toBe(announcement);

    // another one
    updateTextEditor(editor, "PostH");
    await waitFor(() => expect(suggestion()!.textContent).toBe("og"));
    expect(status().textContent).toBe("PostHog. Tab to accept the suggestion");
  });

  it("takes the suggestion on Tab", async () => {
    const editor = await editNewText();
    updateTextEditor(editor, "pos");
    await waitFor(() => expect(isShown()).toBe(true));

    fireEvent.keyDown(editor, { key: KEYS.TAB });

    // in the scene's case
    expect(editor.value).toBe("PostgreSQL");
    expect(editor.selectionStart).toBe(10);
    expect(isShown()).toBe(false);
    await waitFor(() =>
      expect(hint()).not.toContain("Tab to accept the suggestion"),
    );

    Keyboard.exitTextEditor(editor);
    expect((h.elements.at(-1) as ExcalidrawTextElement).originalText).toBe(
      "PostgreSQL",
    );
  });

  it("leaves Tab to indent when there's no suggestion", async () => {
    const editor = await editNewText();
    updateTextEditor(editor, "Hello");
    await nextFrame();

    expect(isShown()).toBe(false);
    fireEvent.keyDown(editor, { key: KEYS.TAB });
    expect(editor.value).toBe("    Hello");
  });

  it("leaves Shift+Tab to outdent", async () => {
    const editor = await editNewText();
    updateTextEditor(editor, "    Pos");
    await waitFor(() => expect(isShown()).toBe(true));

    fireEvent.keyDown(editor, { key: KEYS.TAB, shiftKey: true });
    expect(editor.value).toBe("Pos");
  });

  it("takes only the suggestion for the text as it is", async () => {
    const editor = await editNewText();
    updateTextEditor(editor, "Pos");
    await waitFor(() => expect(isShown()).toBe(true));

    // typed, and Tab pressed, before the suggestion could change
    // (to "PostHog", which was never shown)
    updateTextEditor(editor, "PostH");
    fireEvent.keyDown(editor, { key: KEYS.TAB });

    expect(editor.value).toBe("    PostH");
  });

  it("finishes editing with only what's typed on Escape", async () => {
    const editor = await editNewText();
    updateTextEditor(editor, "Pos");
    await waitFor(() => expect(isShown()).toBe(true));

    Keyboard.exitTextEditor(editor);

    expect((h.elements.at(-1) as ExcalidrawTextElement).originalText).toBe(
      "Pos",
    );
    expect(suggestion()).toBe(null);
    await waitFor(() =>
      expect(hint()).not.toContain("Tab to accept the suggestion"),
    );
  });

  it("suggests only where nothing follows on the line", async () => {
    const editor = await editNewText();
    updateTextEditor(editor, "Pos replica");
    editor.setSelectionRange(3, 3);
    fireEvent.keyUp(editor);
    await nextFrame();
    expect(isShown()).toBe(false);

    updateTextEditor(editor, "Pos\nreplica");
    editor.setSelectionRange(3, 3);
    fireEvent.keyUp(editor);
    await waitFor(() => expect(isShown()).toBe(true));
  });

  it("never suggests the edited text's own words", async () => {
    API.setElements([
      API.createElement({ type: "text", id: "only", text: "PostgreSQL" }),
    ]);
    API.setAppState({ selectedElementIds: { only: true } });
    Keyboard.keyPress(KEYS.ENTER);
    const editor = await getTextEditor();

    updateTextEditor(editor, "PostgreSQL Pos");
    await nextFrame();
    expect(isShown()).toBe(false);
  });

  it("suggests nothing on a right-to-left line", async () => {
    API.setElements([API.createElement({ type: "text", text: "שלום עולם" })]);
    // (which would be suggested, were the line left to right)
    expect(getCompletion(collectSceneWords(h.elements, "none"), "של")).toBe(
      "שלום",
    );
    const editor = await editNewText();

    updateTextEditor(editor, "של");
    await nextFrame();
    expect(isShown()).toBe(false);
  });

  it("hides while an input method composes", async () => {
    const editor = await editNewText();
    updateTextEditor(editor, "Pos");
    await waitFor(() => expect(isShown()).toBe(true));

    fireEvent.compositionStart(editor);
    expect(isShown()).toBe(false);
    fireEvent.keyDown(editor, { key: KEYS.TAB, isComposing: true });
    expect(editor.value).toBe("Pos");

    fireEvent.compositionEnd(editor);
    await waitFor(() => expect(isShown()).toBe(true));
  });
});
