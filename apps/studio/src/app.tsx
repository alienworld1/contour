import { useCallback, useEffect, useState } from 'react'
import { Landing } from './landing.tsx'
import { Studio } from './studio.tsx'
import { useTheme } from './theme.ts'

type Route = 'landing' | 'studio'

function resolveRoute(loc: Location): Route {
  if (loc.pathname === '/studio' || loc.pathname.startsWith('/studio/')) {
    return 'studio'
  }
  const params = new URLSearchParams(loc.search)
  if (
    loc.pathname === '/' &&
    (loc.hash.startsWith('#blueprint=') ||
      params.has('market') ||
      params.has('preset'))
  ) {
    window.history.replaceState(null, '', '/studio' + loc.search + loc.hash)
    return 'studio'
  }
  return 'landing'
}

export function App() {
  const [route, setRoute] = useState<Route>(() => resolveRoute(window.location))
  const [theme, toggleTheme] = useTheme()

  useEffect(() => {
    function onPopState() {
      setRoute(resolveRoute(window.location))
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])

  useEffect(() => {
    document.title =
      route === 'studio'
        ? 'Contour: Payoff-first liquidity studio'
        : 'Contour: Give your liquidity shape'
  }, [route])

  const navigate = useCallback((to: string) => {
    const target = new URL(to, window.location.origin)
    const current =
      window.location.pathname + window.location.search + window.location.hash
    const next = target.pathname + target.search + target.hash
    if (current !== next) {
      window.history.pushState(null, '', next)
    }
    setRoute(resolveRoute(window.location))
    window.scrollTo(0, 0)
  }, [])

  if (route === 'studio') {
    return (
      <Studio onNavigate={navigate} theme={theme} onToggleTheme={toggleTheme} />
    )
  }

  return (
    <Landing onNavigate={navigate} theme={theme} onToggleTheme={toggleTheme} />
  )
}
