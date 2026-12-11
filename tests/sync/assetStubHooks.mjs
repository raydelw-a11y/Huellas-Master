// Node module hooks for tests that import page code: images and styles (bundled by Vite in the app) load as a
// placeholder string instead of failing on their file extension.
const ASSET_RE = /\.(png|jpe?g|gif|webp|svg|mp3|mp4|woff2?|ttf|otf|css)(\?.*)?$/i;

export async function load(url, context, nextLoad) {
  if (ASSET_RE.test(url)) {
    return { format: 'module', source: `export default ${JSON.stringify(url)};`, shortCircuit: true };
  }
  return nextLoad(url, context);
}
