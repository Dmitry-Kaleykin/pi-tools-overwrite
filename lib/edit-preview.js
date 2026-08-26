function isSingleEdit(value) {
  return value
    && typeof value === "object"
    && !Array.isArray(value)
    && typeof value.oldText === "string"
    && typeof value.newText === "string";
}

function getPreviewInput(args) {
  if (!args || typeof args !== "object") return null;

  const path = typeof args.path === "string"
    ? args.path
    : typeof args.file_path === "string"
      ? args.file_path
      : null;
  if (!path) return null;

  if (
    Array.isArray(args.edits)
    && args.edits.length > 0
    && args.edits.every(isSingleEdit)
  ) {
    return { path, edits: args.edits };
  }

  if (typeof args.oldText === "string" && typeof args.newText === "string") {
    return { path, edits: [{ oldText: args.oldText, newText: args.newText }] };
  }

  return null;
}

function getPreviewKey(input) {
  return input ? JSON.stringify({ path: input.path, edits: input.edits }) : undefined;
}

function asPreviewError(error) {
  return { error: error instanceof Error ? error.message : String(error) };
}

/**
 * Keep Pi's native edit component and result renderer, but replace the native
 * renderCall preview task. Pi's preview reads files directly as UTF-8 instead
 * of using the operations supplied to createEditToolDefinition().
 *
 * Calling the native renderer with argsComplete=false lets it retain ownership
 * of component creation, styling, argument-key resets, and final-result state
 * without starting that UTF-8-only task. The replacement preview writes the
 * same {diff, firstChangedLine} or {error} state into the native component.
 */
export function createEncodingAwareEditRenderCall(nativeRenderCall, computePreview) {
  return function renderEncodingAwareEditCall(args, theme, context) {
    const component = nativeRenderCall(args, theme, {
      ...context,
      argsComplete: false,
    });

    const previewInput = getPreviewInput(args);
    const previewKey = getPreviewKey(previewInput);
    const callComponent = context.state.callComponent;

    if (
      context.argsComplete
      && previewInput
      && callComponent
      && !callComponent.preview
      && !callComponent.previewPending
    ) {
      callComponent.previewPending = true;
      const requestKey = previewKey;

      // Start before renderCall returns so the no-write preview enters Pi's
      // shared file-mutation queue before actual execution can begin.
      let previewTask;
      try {
        previewTask = Promise.resolve(computePreview(previewInput));
      } catch (error) {
        previewTask = Promise.resolve(asPreviewError(error));
      }

      void previewTask
        .catch(asPreviewError)
        .then((preview) => {
          if (callComponent.previewArgsKey !== requestKey) return;
          callComponent.preview = preview;
          callComponent.previewPending = false;
          context.invalidate();
        });
    }

    return component;
  };
}
