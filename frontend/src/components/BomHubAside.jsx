import React, { useEffect, useMemo, useState } from 'react';
import { Download } from 'lucide-react';
import { getMyActivity, downloadBomTemplate, downloadCreateBomTemplate } from '../services/api';
import { activityLabel, formatActivityTime } from '../utils/activityFormat';
import { useToast } from '../context/ToastContext';
import { Button } from './ui/button';

const BOM_OBJECT_ACTIONS = new Set(['bom.display', 'bom.create', 'bom.copy', 'bom.change', 'bom.delete', 'bom.validate']);

/** Side panel of the BOM module page: your recent BOMs, templates, and limits. */
export default function BomHubAside({ permittedActions = new Set(), onOpenActivity }) {
  const toast = useToast();
  const canBulkCreate = permittedActions.has('bulk_create_bom');
  const canBulkCopy = permittedActions.has('bulk_bom');
  const canChange = permittedActions.has('change_bom');
  const [state, setState] = useState({ loading: true, rows: [] });
  const [downloading, setDownloading] = useState(null);

  useEffect(() => {
    const controller = new AbortController();
    getMyActivity({ feature: 'bom', pageSize: 30 }, { signal: controller.signal })
      .then((res) => setState({ loading: false, rows: Array.isArray(res?.data) ? res.data : [] }))
      .catch(() => {
        if (!controller.signal.aborted) setState({ loading: false, rows: [] });
      });
    return () => controller.abort();
  }, []);

  // Latest entry per BOM (material/plant), newest first, up to five
  const recent = useMemo(() => {
    const seen = new Set();
    const list = [];
    for (const row of state.rows) {
      if (!BOM_OBJECT_ACTIONS.has(row.action) || !row.target || seen.has(row.target)) continue;
      seen.add(row.target);
      list.push(row);
      if (list.length === 5) break;
    }
    return list;
  }, [state.rows]);

  const download = async (kind) => {
    setDownloading(kind);
    try {
      if (kind === 'create') await downloadCreateBomTemplate();
      else await downloadBomTemplate();
    } catch (err) {
      toast?.error?.('The template could not be downloaded. Please try again.');
    } finally {
      setDownloading(null);
    }
  };

  return (
    <>
      <section className="rx-hub-card" aria-labelledby="rx-hub-recent-title">
        <div className="rx-hub-card-head">
          <h2 id="rx-hub-recent-title" className="rx-hub-card-title">Your recent BOMs</h2>
        </div>
        {state.loading ? (
          <p className="rx-hub-side-empty">Loading…</p>
        ) : recent.length === 0 ? (
          <p className="rx-hub-side-empty">BOMs you work on will show here.</p>
        ) : (
          <ul className="rx-hub-recent">
            {recent.map((row) => {
              const [material, plant] = String(row.target).split('/');
              return (
                <li key={row.id} className="rx-hub-recent-item">
                  <div className="rx-hub-recent-top">
                    <span className="rx-hub-recent-material">{material}</span>
                    <span className="rx-hub-recent-time">{formatActivityTime(row.created_at)}</span>
                  </div>
                  <div className="rx-hub-recent-meta">
                    {plant ? `Plant ${plant} · ` : ''}{activityLabel(row)}{row.status === 'failed' ? ' failed' : ''}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        {onOpenActivity && (
          <div className="rx-hub-side-foot">
            <button type="button" className="rx-hub-link" onClick={onOpenActivity}>See all your activity</button>
          </div>
        )}
      </section>

      {(canBulkCreate || canBulkCopy) && (
        <section className="rx-hub-card" aria-labelledby="rx-hub-templates-title">
          <div className="rx-hub-card-head">
            <h2 id="rx-hub-templates-title" className="rx-hub-card-title">Spreadsheet templates</h2>
          </div>
          <div className="rx-hub-templates">
            {canBulkCreate && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                isLoading={downloading === 'create'}
                onClick={() => download('create')}
              >
                <Download aria-hidden="true" />
                Bulk create template (.xlsx)
              </Button>
            )}
            {canBulkCopy && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                isLoading={downloading === 'copy'}
                onClick={() => download('copy')}
              >
                <Download aria-hidden="true" />
                Bulk copy template (.xlsx)
              </Button>
            )}
          </div>
        </section>
      )}

      <section className="rx-hub-note" aria-labelledby="rx-hub-note-title">
        <h2 id="rx-hub-note-title" className="rx-hub-note-title">Good to know</h2>
        <ul className="rx-hub-note-list">
          {(canBulkCreate || canBulkCopy) && <li>Bulk jobs take up to 500 rows per file.</li>}
          {canChange && <li>Each change saves up to 2 new items and 1 unit, storage location or text edit at a time.</li>}
          <li>A BOM someone else is changing stays locked until they finish.</li>
        </ul>
      </section>
    </>
  );
}
