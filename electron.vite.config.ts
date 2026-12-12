import { resolve } from 'path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { thirdPartyLicenses } from './scripts/third-party-licenses'
import { componentLicenses } from './scripts/component-licenses'
import { systemCoreDefaultPath, systemCoreOnlyBuild, systemServicePath } from './scripts/build-env'

const buildDefines = {
  __KOKOROBOX_SYSTEM_CORE_PATH__: JSON.stringify(systemCoreDefaultPath),
  __KOKOROBOX_SYSTEM_SERVICE_PATH__: JSON.stringify(systemServicePath)
}
const omitExternalRendererResources = {
  name: 'omit-external-renderer-resources',
  enforce: 'pre' as const,
  transform(source: string, id: string): string | undefined {
    if (!systemCoreOnlyBuild || !id.endsWith('/src/renderer/src/assets/main.css')) return
    return source.replace(/@font-face\s*\{[^}]*twemoji\.woff2[^}]*\}/, '')
  }
}

export default defineConfig({
  main: {
    plugins: [thirdPartyLicenses('main', true), componentLicenses()],
    define: {
      ...buildDefines,
      __KOKOROBOX_BUILD_NUMBER__: JSON.stringify(Number(process.env.KOKOROBOX_BUILD_NUMBER || 0))
    },
    build: {
      externalizeDeps: {
        exclude: ['age-encryption']
      }
    }
  },
  preload: {
    plugins: [thirdPartyLicenses('preload')],
    build: {
      externalizeDeps: true
    }
  },
  renderer: {
    define: buildDefines,
    build: {
      rollupOptions: {
        input: {
          index: resolve('src/renderer/index.html'),
          floating: resolve('src/renderer/floating.html'),
          traymenu: resolve('src/renderer/traymenu.html')
        }
      }
    },
    resolve: {
      alias: {
        '@renderer': resolve('src/renderer/src')
      }
    },
    plugins: [omitExternalRendererResources, react(), tailwindcss(), thirdPartyLicenses('renderer')]
  }
})
