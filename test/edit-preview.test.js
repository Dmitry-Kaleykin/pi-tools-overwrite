import assert from "node:assert/strict";
import test from "node:test";
import { createEncodingAwareEditRenderCall } from "../lib/edit-preview.js";

function makeNativeRenderer(seenContexts) {
  return (args, _theme, context) => {
    seenContexts.push(context);
    const previewKey = args?.path && Array.isArray(args.edits)
      ? JSON.stringify({ path: args.path, edits: args.edits })
      : undefined;

    const component = context.state.callComponent ?? {
      preview: undefined,
      previewArgsKey: undefined,
      previewPending: false,
    };
    context.state.callComponent = component;

    if (component.previewArgsKey !== previewKey) {
      component.preview = undefined;
      component.previewArgsKey = previewKey;
      component.previewPending = false;
    }
    return component;
  };
}

function nextTurn() {
  return new Promise((resolve) => setImmediate(resolve));
}

test("encoding-aware renderCall suppresses Pi's native preview task", async () => {
  const seenContexts = [];
  const state = {};
  let invalidations = 0;
  const args = {
    path: "legacy.inc",
    edits: [{ oldText: "Привет", newText: "Здравствуйте" }],
  };
  let previewStarted = false;
  const renderCall = createEncodingAwareEditRenderCall(
    makeNativeRenderer(seenContexts),
    async () => {
      previewStarted = true;
      return { diff: "+Здравствуйте", firstChangedLine: 1 };
    },
  );

  renderCall(args, {}, {
    argsComplete: true,
    state,
    invalidate() {
      invalidations += 1;
    },
  });
  assert.equal(previewStarted, true);
  await nextTurn();

  assert.equal(seenContexts[0].argsComplete, false);
  assert.deepEqual(state.callComponent.preview, {
    diff: "+Здравствуйте",
    firstChangedLine: 1,
  });
  assert.equal(state.callComponent.previewPending, false);
  assert.equal(invalidations, 1);
});

test("preview failures populate the native component's error state", async () => {
  const state = {};
  const renderCall = createEncodingAwareEditRenderCall(
    makeNativeRenderer([]),
    async () => {
      throw new Error("Could not find edits[3]");
    },
  );

  renderCall(
    { path: "legacy.inc", edits: [{ oldText: "old", newText: "new" }] },
    {},
    { argsComplete: true, state, invalidate() {} },
  );
  await nextTurn();

  assert.deepEqual(state.callComponent.preview, {
    error: "Could not find edits[3]",
  });
  assert.equal(state.callComponent.previewPending, false);
});

test("a stale asynchronous preview cannot replace newer arguments", async () => {
  const state = {};
  const resolvers = [];
  const renderCall = createEncodingAwareEditRenderCall(
    makeNativeRenderer([]),
    () => new Promise((resolve) => resolvers.push(resolve)),
  );
  const context = { argsComplete: true, state, invalidate() {} };

  renderCall(
    { path: "legacy.inc", edits: [{ oldText: "first", newText: "one" }] },
    {},
    context,
  );
  await nextTurn();
  renderCall(
    { path: "legacy.inc", edits: [{ oldText: "second", newText: "two" }] },
    {},
    context,
  );
  await nextTurn();

  resolvers[0]({ diff: "stale", firstChangedLine: 1 });
  await nextTurn();
  assert.equal(state.callComponent.preview, undefined);

  resolvers[1]({ diff: "current", firstChangedLine: 2 });
  await nextTurn();
  assert.deepEqual(state.callComponent.preview, {
    diff: "current",
    firstChangedLine: 2,
  });
});
