// Plotly's 3D scenes and deck.gl overlays do not free their WebGL contexts when
// they are purged/finalized. Chromium caps live contexts at 16, so after
// opening a handful of 3D graphs or maps it starts dropping the oldest
// context ("Too many active WebGL contexts"). Collect the contexts before a
// view is torn down and release them explicitly afterwards.

type GlContext = WebGLRenderingContext | WebGL2RenderingContext;

export function collectWebglContexts(root: HTMLElement | null): GlContext[] {
  if (!root) return [];
  const contexts: GlContext[] = [];
  root.querySelectorAll('canvas').forEach((canvas) => {
    // getContext returns the existing context, or null if the canvas already
    // holds a different kind of context (e.g. 2d).
    const context =
      (canvas.getContext('webgl2') as GlContext | null) ?? (canvas.getContext('webgl') as GlContext | null);
    if (context) contexts.push(context);
  });
  return contexts;
}

export function releaseWebglContexts(contexts: GlContext[]) {
  for (const context of contexts) {
    if (context.isContextLost()) continue;
    context.getExtension('WEBGL_lose_context')?.loseContext();
  }
}
