// Probe of the incremental-v1 TanStack fixture: render useQuery from the BUILT react-query package (never its source) in
// jsdom and report whether the "no queryFn" console error appeared. Only that message is observed; unrelated console
// noise is ignored. Usage: node query-warning.mjs --package <packages/react-query> --needle <text>
import { createRequire } from 'node:module';
import { join } from 'node:path';

const args = process.argv.slice(2);
const pkg = args[args.indexOf('--package') + 1];
const needle = args[args.indexOf('--needle') + 1];
const require = createRequire(join(pkg, 'package.json'));
const { JSDOM } = require('jsdom');
const React = require('react');
const { createRoot } = require('react-dom/client');
const lib = require(join(pkg, 'build', 'modern', 'index.cjs'));

const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const seen = [];
const original = console.error;
console.error = (...a) => {
  const text = a.map(String).join(' ');
  if (text.includes(needle)) seen.push(text);
};

async function render(options) {
  const before = seen.length;
  const client = new lib.QueryClient();
  function App() {
    lib.useQuery(options);
    return null;
  }
  const root = createRoot(dom.window.document.getElementById('root'));
  await React.act(async () => {
    root.render(React.createElement(lib.QueryClientProvider, { client }, React.createElement(App)));
  });
  await React.act(async () => {
    root.unmount();
  });
  client.clear();
  return seen.length > before;
}

const noQueryFn = await render({ queryKey: ['incremental-probe', 'no-fn'], enabled: false });
const withQueryFn = await render({ queryKey: ['incremental-probe', 'with-fn'], queryFn: () => 'x', enabled: false });
console.error = original;
console.log(JSON.stringify({ noQueryFn, withQueryFn }));
process.exit(0);
