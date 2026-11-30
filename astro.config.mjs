import { defineConfig } from 'astro/config';
import tailwindcss from '@tailwindcss/vite';
import mdx from '@astrojs/mdx';
import { satteri } from '@astrojs/markdown-satteri';
import { defineHastPlugin, htmlToHast } from 'satteri';
import katex from 'katex';

const katexPlugin = defineHastPlugin({
  name: 'katex',
  element: [
    {
      filter: ['pre'],
      visit(node, ctx) {
        const code = node.children?.find(
          (child) => child.type === 'element' && child.tagName === 'code',
        );
        const classes = code?.properties?.className;
        if (!Array.isArray(classes) || !classes.includes('language-math')) return;
        const html = katex.renderToString(ctx.textContent(code), {
          displayMode: true,
          throwOnError: false,
        });
        const tree = htmlToHast(html, { fragment: true });
        return 'children' in tree ? tree.children[0] : undefined;
      },
    },
    {
      filter: ['code'],
      visit(node, ctx) {
        const classes = node.properties?.className;
        if (!Array.isArray(classes) || !classes.includes('language-math')) return;
        const parent = ctx.parent(node);
        if (parent?.type === 'element' && parent.tagName === 'pre') return;
        const displayMode = classes.includes('math-display');
        const html = katex.renderToString(ctx.textContent(node), {
          displayMode,
          throwOnError: false,
        });
        const tree = htmlToHast(html, { fragment: true });
        return 'children' in tree ? tree.children[0] : undefined;
      },
    },
  ],
});

const tableScrollPlugin = defineHastPlugin({
  name: 'table-scroll',
  element: {
    filter: ['table'],
    visit(node, ctx) {
      ctx.wrapNode(node, {
        type: 'element',
        tagName: 'div',
        properties: { className: ['table-scroll'], tabIndex: 0 },
        children: [],
      });
    },
  },
});

export default defineConfig({
  site: 'https://abdullahbagyapan.com',
  integrations: [mdx()],
  markdown: {
    processor: satteri({
      features: { math: true },
      hastPlugins: [katexPlugin, tableScrollPlugin],
    }),
  },
  vite: {
    plugins: [tailwindcss()],
  },
});
