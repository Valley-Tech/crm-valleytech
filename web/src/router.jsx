import React, { createContext, useContext, useEffect, useState, useCallback } from 'react';

/**
 * Enrutador mínimo sobre history.pushState. Suficiente para un panel de
 * administración y una dependencia menos que mantener.
 */
const RouterContext = createContext({ path: '/', search: '', navigate: () => {} });

export function RouterProvider({ children }) {
  const [path, setPath] = useState(() => window.location.pathname);
  const [search, setSearch] = useState(() => window.location.search);

  useEffect(() => {
    const onPop = () => { setPath(window.location.pathname); setSearch(window.location.search); };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const navigate = useCallback((to, { replace = false } = {}) => {
    if (to === window.location.pathname + window.location.search) return;
    window.history[replace ? 'replaceState' : 'pushState']({}, '', to);
    // La ruta (path) va sin "?…": así /analytics?tab=fallas sigue coincidiendo con /analytics.
    setPath(window.location.pathname);
    setSearch(window.location.search);
  }, []);

  return <RouterContext.Provider value={{ path, search, navigate }}>{children}</RouterContext.Provider>;
}

export const useRouter = () => useContext(RouterContext);

export function Link({ to, className = '', activeClassName = 'active', exact = false, children, ...rest }) {
  const { path, navigate } = useRouter();
  const base = String(to).split('?')[0];
  const isActive = exact ? path === base : path === base || path.startsWith(base + '/');
  return (
    <a
      href={to}
      className={`${className} ${isActive ? activeClassName : ''}`.trim()}
      onClick={(event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
        event.preventDefault();
        navigate(to);
      }}
      {...rest}
    >
      {children}
    </a>
  );
}

/** Devuelve los parámetros de una ruta con patrón tipo "/campaigns/:id". */
export function matchPath(pattern, path) {
  const p = pattern.split('/').filter(Boolean);
  const s = path.split('/').filter(Boolean);
  if (p.length !== s.length) return null;
  const params = {};
  for (let i = 0; i < p.length; i += 1) {
    if (p[i].startsWith(':')) params[p[i].slice(1)] = decodeURIComponent(s[i]);
    else if (p[i] !== s[i]) return null;
  }
  return params;
}
