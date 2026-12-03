import { useEffect, useRef } from 'react';
import { toAppHighlight } from '../pdf/PdfPane';
import { usePaper } from '../state/paper';
import { useViewer } from '../state/viewer';

/** A saved note search opens the saved highlight, including area-only notes. */
export function SearchHighlightNavigation() {
  const { paper, highlights } = usePaper();
  const { utilsRef, setTab, setSidebarOpen, setPdfMode } = useViewer();
  const navigation = useRef({ hash: '', opened: false, reached: false });
  useEffect(() => {
    let timer: number | undefined;
    const navigate = () => {
      clearInterval(timer);
      const hash = window.location.hash;
      if (navigation.current.hash !== hash) navigation.current = { hash, opened: false, reached: false };
      const target = navigation.current;
      if (!hash.startsWith('#highlight-') || target.reached) return;
      let id: string;
      try { id = decodeURIComponent(hash.slice(11)); } catch { return; }
      const highlight = highlights.find((h) => h.id === id);
      if (!highlight) return;
      if (!target.opened) {
        setTab('highlights');
        setSidebarOpen(true);
        setPdfMode('split');
        target.opened = true;
      }
      let attempts = 0;
      timer = window.setInterval(() => {
        const utils = utilsRef.current;
        const viewer = utils?.getViewer();
        if (utils && viewer?.getPageView(highlight.position.boundingRect.pageNumber - 1)?.viewport) {
          utils.scrollToHighlight(toAppHighlight(highlight));
          target.reached = true;
          clearInterval(timer);
        } else if (++attempts >= 100) clearInterval(timer);
      }, 100);
    };
    navigate();
    window.addEventListener('hashchange', navigate);
    return () => { clearInterval(timer); window.removeEventListener('hashchange', navigate); };
  }, [paper.id, highlights, utilsRef, setTab, setSidebarOpen, setPdfMode]);
  return null;
}
