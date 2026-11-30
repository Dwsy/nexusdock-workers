import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowLeft, FolderInput, Plus, RefreshCw, Save, Search, Trash2 } from "lucide-react";
import { apiRequest, encodePathSegments } from "../api/client";
import type { RecallCard, RecallEntry, RecallSearchResult } from "../api/types";
import { EmptyState, ErrorBanner, LoadingState } from "../components/StateViews";
import { StatusBadge } from "../components/StatusBadge";
import { useI18n } from "../i18n";

type RecallTab = "files" | "cards" | "search";

export function RecallPage() {
  const { t, formatTime } = useI18n();
  const [tab, setTab] = useState<RecallTab>("files");

  // Files state
  const [entries, setEntries] = useState<RecallEntry[]>([]);
  const [filesLoading, setFilesLoading] = useState(true);
  const [filesError, setFilesError] = useState<unknown>(null);
  const [filter, setFilter] = useState("");
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [detail, setDetail] = useState<RecallEntry | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<unknown>(null);
  const [editorText, setEditorText] = useState("");
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  // Create modal
  const [showCreate, setShowCreate] = useState(false);
  const [newPath, setNewPath] = useState("");
  const [newContent, setNewContent] = useState("");
  const [createError, setCreateError] = useState<unknown>(null);

  // Cards state
  const [cards, setCards] = useState<RecallCard[]>([]);
  const [cardsLoading, setCardsLoading] = useState(false);
  const [cardsError, setCardsError] = useState<unknown>(null);
  const [selectedCard, setSelectedCard] = useState<RecallCard | null>(null);

  // Search state
  const [query, setQuery] = useState("");
  const [semantic, setSemantic] = useState(true);
  const [searchResults, setSearchResults] = useState<RecallSearchResult[]>([]);
  const [searchMode, setSearchMode] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<unknown>(null);

  const loadFiles = useCallback(async () => {
    setFilesLoading(true);
    setFilesError(null);
    try {
      const res = await apiRequest<{ entries?: RecallEntry[] }>("/v1/recall?max_entries=200");
      setEntries(res.entries ?? []);
    } catch (err) {
      setFilesError(err);
    } finally {
      setFilesLoading(false);
    }
  }, []);

  const loadCards = useCallback(async () => {
    setCardsLoading(true);
    setCardsError(null);
    try {
      const res = await apiRequest<{ cards?: RecallCard[] }>("/v1/recall/cards");
      setCards(res.cards ?? []);
    } catch (err) {
      setCardsError(err);
    } finally {
      setCardsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadFiles();
  }, [loadFiles]);

  useEffect(() => {
    if (tab === "cards" && cards.length === 0 && !cardsLoading) {
      void loadCards();
    }
  }, [tab, cards.length, cardsLoading, loadCards]);

  const openFile = useCallback(async (path: string) => {
    setSelectedPath(path);
    setDetailLoading(true);
    setDetailError(null);
    setNotice(null);
    try {
      const res = await apiRequest<{ recall: RecallEntry }>(`/v1/recall/${encodePathSegments(path)}`);
      setDetail(res.recall);
      setEditorText(res.recall.content ?? res.recall.body ?? "");
    } catch (err) {
      setDetail(null);
      setDetailError(err);
    } finally {
      setDetailLoading(false);
    }
  }, []);

  const filteredEntries = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter((e) => e.path.toLowerCase().includes(q) || (e.name ?? "").toLowerCase().includes(q));
  }, [entries, filter]);

  const handleSave = async () => {
    if (!selectedPath || saving) return;
    setSaving(true);
    setDetailError(null);
    setNotice(null);
    try {
      const res = await apiRequest<{ recall: RecallEntry }>(`/v1/recall/${encodePathSegments(selectedPath)}`, {
        method: "PATCH",
        body: { content: editorText },
      });
      setDetail(res.recall);
      setNotice(t("recall.saved"));
      void loadFiles();
    } catch (err) {
      setDetailError(err);
    } finally {
      setSaving(false);
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newPath.trim()) return;
    setSaving(true);
    setCreateError(null);
    try {
      const res = await apiRequest<{ recall: RecallEntry }>("/v1/recall", {
        method: "POST",
        body: { path: newPath.trim(), content: newContent, overwrite: false, confirmed: true },
      });
      setShowCreate(false);
      setNewPath("");
      setNewContent("");
      await loadFiles();
      setSelectedPath(res.recall.path);
      setDetail(res.recall);
      setEditorText(res.recall.content ?? res.recall.body ?? "");
      setNotice(t("recall.saved"));
    } catch (err) {
      setCreateError(err);
    } finally {
      setSaving(false);
    }
  };

  const handleMove = async () => {
    if (!selectedPath) return;
    const to = window.prompt(t("recall.moveTo"), selectedPath);
    if (!to || to.trim() === selectedPath) return;
    setSaving(true);
    setDetailError(null);
    try {
      await apiRequest("/v1/recall/move", {
        method: "POST",
        body: { from_path: selectedPath, to_path: to.trim() },
      });
      await loadFiles();
      await openFile(to.trim());
    } catch (err) {
      setDetailError(err);
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!selectedPath) return;
    if (!window.confirm(t("recall.deleteConfirm", { path: selectedPath }))) return;
    setSaving(true);
    setDetailError(null);
    try {
      await apiRequest(`/v1/recall/${encodePathSegments(selectedPath)}?confirmed=1`, {
        method: "DELETE",
      });
      setSelectedPath(null);
      setDetail(null);
      setNotice(t("recall.deleted"));
      await loadFiles();
    } catch (err) {
      setDetailError(err);
    } finally {
      setSaving(false);
    }
  };

  const handleSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!query.trim()) return;
    setSearching(true);
    setSearchError(null);
    try {
      const res = await apiRequest<{ results?: RecallSearchResult[]; mode?: string }>("/v1/recall/search", {
        method: "POST",
        body: { query: query.trim(), semantic, max_results: 30 },
      });
      setSearchResults(res.results ?? []);
      setSearchMode(res.mode ?? (semantic ? "hybrid" : "lexical"));
    } catch (err) {
      setSearchError(err);
    } finally {
      setSearching(false);
    }
  };

  return (
    <div>
      <div className="nx-row-between" style={{ marginBottom: 8 }}>
        <div className="nx-tabs" style={{ marginBottom: 0, borderBottom: "none" }}>
          <button type="button" className={`nx-tab ${tab === "files" ? "is-active" : ""}`} onClick={() => setTab("files")}>
            {t("recall.tab.files")} ({entries.length})
          </button>
          <button type="button" className={`nx-tab ${tab === "cards" ? "is-active" : ""}`} onClick={() => setTab("cards")}>
            {t("recall.tab.cards")} ({cards.length})
          </button>
          <button type="button" className={`nx-tab ${tab === "search" ? "is-active" : ""}`} onClick={() => setTab("search")}>
            {t("recall.tab.search")}
          </button>
        </div>

        <div className="nx-row">
          {tab === "files" && (
            <button type="button" className="nx-btn is-primary is-sm" onClick={() => setShowCreate(true)}>
              <Plus size={14} />
              {t("recall.newDoc")}
            </button>
          )}
          <button
            type="button"
            className="nx-btn is-sm"
            onClick={() => void (tab === "cards" ? loadCards() : loadFiles())}
          >
            <RefreshCw size={13} />
            {t("common.refresh")}
          </button>
        </div>
      </div>

      {notice && <div className="nx-alert is-success" style={{ marginBottom: 12 }}>{notice}</div>}

      {tab === "files" && (
        <div className={`nx-split ${selectedPath ? "has-selection" : ""}`}>
          <div className="nx-master">
            <div className="nx-master-head">
              <input
                className="nx-input"
                type="search"
                placeholder={t("recall.filterPlaceholder")}
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              />
            </div>
            {filesLoading ? (
              <LoadingState />
            ) : filesError != null ? (
              <div style={{ padding: 12 }}>
                <ErrorBanner error={filesError} onRetry={() => void loadFiles()} />
              </div>
            ) : filteredEntries.length === 0 ? (
              <EmptyState title={t("recall.emptyFiles")} />
            ) : (
              <ul className="nx-master-list">
                {filteredEntries.map((entry) => (
                  <li key={entry.path}>
                    <button
                      type="button"
                      className={`nx-list-row ${selectedPath === entry.path ? "is-selected" : ""}`}
                      onClick={() => void openFile(entry.path)}
                    >
                      <div className="nx-list-row-top">
                        <span className="nx-list-row-title">{entry.name}</span>
                        {entry.size_bytes != null && (
                          <span className="nx-mono nx-muted" style={{ fontSize: 11 }}>{entry.size_bytes} B</span>
                        )}
                      </div>
                      <div className="nx-list-row-sub nx-mono">{entry.path}</div>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="nx-detail">
            {!selectedPath ? (
              <EmptyState title={t("common.selectItem")} />
            ) : detailLoading ? (
              <LoadingState />
            ) : (
              <div>
                <div className="nx-detail-head">
                  <div style={{ minWidth: 0 }}>
                    <button
                      type="button"
                      className="nx-btn is-sm is-ghost nx-mobile-only"
                      style={{ marginBottom: 6 }}
                      onClick={() => setSelectedPath(null)}
                    >
                      <ArrowLeft size={14} />
                      {t("common.back")}
                    </button>
                    <h2 className="nx-detail-title nx-mono">{selectedPath}</h2>
                    {detail?.updated_at && (
                      <div className="nx-muted">{formatTime(detail.updated_at)}</div>
                    )}
                  </div>
                  <div className="nx-row">
                    <button type="button" className="nx-btn is-sm" onClick={() => void handleMove()} disabled={saving}>
                      <FolderInput size={13} />
                      {t("recall.move")}
                    </button>
                    <button type="button" className="nx-btn is-sm is-danger" onClick={() => void handleDelete()} disabled={saving}>
                      <Trash2 size={13} />
                      {t("common.delete")}
                    </button>
                    <button type="button" className="nx-btn is-sm is-primary" onClick={() => void handleSave()} disabled={saving}>
                      <Save size={13} />
                      {saving ? t("common.saving") : t("recall.saveChanges")}
                    </button>
                  </div>
                </div>

                {detailError != null && <div style={{ marginBottom: 12 }}><ErrorBanner error={detailError} /></div>}

                <textarea
                  className="nx-textarea nx-mono"
                  style={{ minHeight: 420 }}
                  value={editorText}
                  onChange={(e) => setEditorText(e.target.value)}
                />
              </div>
            )}
          </div>
        </div>
      )}

      {tab === "cards" && (
        <div className={`nx-split ${selectedCard ? "has-selection" : ""}`}>
          <div className="nx-master">
            {cardsLoading ? (
              <LoadingState />
            ) : cardsError != null ? (
              <div style={{ padding: 12 }}>
                <ErrorBanner error={cardsError} onRetry={() => void loadCards()} />
              </div>
            ) : cards.length === 0 ? (
              <EmptyState title={t("recall.emptyCards")} />
            ) : (
              <ul className="nx-master-list">
                {cards.map((card) => (
                  <li key={card.path}>
                    <button
                      type="button"
                      className={`nx-list-row ${selectedCard?.path === card.path ? "is-selected" : ""}`}
                      onClick={() => setSelectedCard(card)}
                    >
                      <span className="nx-list-row-title">{card.title || card.path}</span>
                      <span className="nx-list-row-sub">{card.summary || card.path}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="nx-detail">
            {!selectedCard ? (
              <EmptyState title={t("common.selectItem")} />
            ) : (
              <div>
                <div className="nx-detail-head">
                  <div>
                    <button
                      type="button"
                      className="nx-btn is-sm is-ghost nx-mobile-only"
                      style={{ marginBottom: 6 }}
                      onClick={() => setSelectedCard(null)}
                    >
                      <ArrowLeft size={14} />
                      {t("common.back")}
                    </button>
                    <h2 className="nx-detail-title">{selectedCard.title || selectedCard.path}</h2>
                    <div className="nx-mono nx-muted">{selectedCard.path}</div>
                  </div>
                  <button
                    type="button"
                    className="nx-btn is-sm"
                    onClick={() => {
                      setTab("files");
                      void openFile(selectedCard.path);
                    }}
                  >
                    {t("common.edit")}
                  </button>
                </div>
                {selectedCard.tags && selectedCard.tags.length > 0 && (
                  <div className="nx-row" style={{ marginBottom: 12 }}>
                    {selectedCard.tags.map((tag) => <StatusBadge key={tag} label={tag} />)}
                  </div>
                )}
                <pre className="nx-pre">{selectedCard.content || selectedCard.summary || ""}</pre>
              </div>
            )}
          </div>
        </div>
      )}

      {tab === "search" && (
        <div className="nx-card">
          <form onSubmit={(e) => void handleSearch(e)} className="nx-row" style={{ marginBottom: 14 }}>
            <input
              className="nx-input"
              style={{ flex: 1, minWidth: 220 }}
              type="search"
              placeholder={t("recall.searchPlaceholder")}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <label className="nx-row" style={{ fontSize: 13, cursor: "pointer" }}>
              <input type="checkbox" checked={semantic} onChange={(e) => setSemantic(e.target.checked)} />
              <span>{t("recall.searchSemantic")}</span>
            </label>
            <button type="submit" className="nx-btn is-primary" disabled={searching}>
              <Search size={14} />
              {t("recall.searchRun")}
            </button>
          </form>

          {searchMode && (
            <div className="nx-muted" style={{ marginBottom: 12 }}>
              {t("recall.searchMode")}: <span className="nx-mono">{searchMode}</span>
            </div>
          )}

          {searchError != null && <ErrorBanner error={searchError} />}
          {searching ? (
            <LoadingState />
          ) : searchResults.length === 0 ? (
            <EmptyState title={t("recall.searchEmpty")} />
          ) : (
            <div className="nx-table-wrap">
              <table className="nx-table">
                <thead>
                  <tr>
                    <th>{t("recall.path")}</th>
                    <th className="nx-num">{t("recall.score")}</th>
                  </tr>
                </thead>
                <tbody>
                  {searchResults.map((r, i) => {
                    const p = r.path || r.id || "";
                    return (
                      <tr key={`${p}-${i}`}>
                        <td>
                          <button
                            type="button"
                            className="nx-btn is-ghost is-sm nx-mono"
                            style={{ padding: 0, height: "auto" }}
                            onClick={() => {
                              if (!p) return;
                              setTab("files");
                              void openFile(p);
                            }}
                          >
                            {p}
                          </button>
                          {r.snippet && <div className="nx-muted" style={{ marginTop: 4 }}>{r.snippet}</div>}
                        </td>
                        <td className="nx-num">
                          {typeof r.score === "number" ? r.score.toFixed(4) : "—"}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {showCreate && (
        <div className="nx-modal-backdrop" onClick={() => setShowCreate(false)}>
          <div className="nx-modal" onClick={(e) => e.stopPropagation()}>
            <h2 style={{ margin: "0 0 14px", fontSize: 16 }}>{t("recall.newDocTitle")}</h2>
            {createError != null && <div style={{ marginBottom: 12 }}><ErrorBanner error={createError} /></div>}
            <form onSubmit={(e) => void handleCreate(e)}>
              <div className="nx-field">
                <label className="nx-field-label">{t("recall.path")}</label>
                <input
                  className="nx-input nx-mono"
                  placeholder={t("recall.pathPlaceholder")}
                  required
                  value={newPath}
                  onChange={(e) => setNewPath(e.target.value)}
                />
              </div>
              <div className="nx-field">
                <label className="nx-field-label">{t("recall.content")}</label>
                <textarea
                  className="nx-textarea nx-mono"
                  style={{ minHeight: 180 }}
                  value={newContent}
                  onChange={(e) => setNewContent(e.target.value)}
                />
              </div>
              <div className="nx-row" style={{ justifyContent: "flex-end" }}>
                <button type="button" className="nx-btn" onClick={() => setShowCreate(false)}>{t("common.cancel")}</button>
                <button type="submit" className="nx-btn is-primary" disabled={saving}>{t("common.create")}</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
