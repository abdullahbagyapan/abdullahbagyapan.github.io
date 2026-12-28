import { defineConfig } from 'astro/config';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  site: 'https://abdullahbagyapan.com',
  vite: {
    plugins: [tailwindcss()],
  },
});
