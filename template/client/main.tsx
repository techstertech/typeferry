import '@/client/styles.css'

import { createRoot } from 'react-dom/client'
import { ClientProvider } from 'typeferry/react'

import { App } from '@/client/app'
import { typeferryClientOptions } from '@/client/typeferry-client'

const root = document.getElementById('root')

if (!root) throw new Error('Missing #root element')

createRoot(root).render(
  <ClientProvider clientOptions={typeferryClientOptions}>
    <App />
  </ClientProvider>,
)
