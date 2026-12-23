// Gemini streams thought summaries as delta.content flagged with extra_content.google.thought.
// Google AI Studio also wraps them in tags: "<thought>" opens the first flagged delta and
// "</thought>" opens the first unflagged delta after it. Google AI Platform sends no tags.

const OPEN_TAG = /^\s*<(think|thought)>/;
const CLOSE_TAG = /^\s*<\/(think|thought)>\s*/;

/**
 * Return a per-stream function that moves flagged thought text in a Chat Completions delta to
 * delta.reasoning_content and strips the AI Studio tags. Returns true when the delta changed.
 */
export function createThoughtSplitter() {
  let inThought = false;
  return delta => {
    if (!delta || typeof delta.content !== 'string') return false;
    if (delta.extra_content?.google?.thought === true) {
      const text = inThought ? delta.content : delta.content.replace(OPEN_TAG, '');
      inThought = true;
      delta.reasoning_content = (typeof delta.reasoning_content === 'string' ? delta.reasoning_content : '') + text;
      delete delta.content;
      return true;
    }
    if (inThought) {
      inThought = false;
      const stripped = delta.content.replace(CLOSE_TAG, '');
      if (stripped !== delta.content) {
        delta.content = stripped;
        return true;
      }
    }
    return false;
  };
}
