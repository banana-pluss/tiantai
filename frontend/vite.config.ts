import {defineConfig} from 'vite'
import vue from '@vitejs/plugin-vue'
export default defineConfig({
  root:'src', plugins:[vue()],
  server:{host:'127.0.0.1',proxy:{'/api':{target:'http://127.0.0.1:18082'}}},
  build:{outDir:'../dist', emptyOutDir:true,cssCodeSplit:false,
    rollupOptions:{output:{inlineDynamicImports:true,entryFileNames:'app.js',assetFileNames:'style.css'}}}
})
