import { useEffect, useMemo, useRef, useState } from "react";
import { CustomCheckbox, SearchField } from "./controls";
import { CheckIcon, ChevronLeftIcon, ChevronRightIcon, HelpIcon, WarningIcon } from "./icons";
import {
  TUTORIAL_CATEGORIES,
  TUTORIAL_TOPICS,
  filterTutorialTopics,
  type TutorialTopic,
} from "./tutorial-content";
import { readTutorialProgress, writeTutorialProgress } from "./tutorial-progress";
import { TutorialVisual } from "./tutorial-visuals";

export default function TutorialPage({
  accountKey,
  persistProgress,
  onBack,
}: {
  accountKey: string;
  persistProgress: boolean;
  onBack: () => void;
}) {
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("semua");
  const [openTopicId, setOpenTopicId] = useState<string | null>(null);
  const [done, setDone] = useState<string[]>(() => readTutorialProgress(accountKey, persistProgress));
  const headingRef = useRef<HTMLHeadingElement | null>(null);

  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  useEffect(() => {
    setDone(readTutorialProgress(accountKey, persistProgress));
  }, [accountKey, persistProgress]);

  const results = useMemo(() => filterTutorialTopics(query, category), [query, category]);
  const doneSet = useMemo(() => new Set(done), [done]);
  const progressPct = TUTORIAL_TOPICS.length
    ? Math.round((done.length / TUTORIAL_TOPICS.length) * 100)
    : 0;

  function toggleDone(topic: TutorialTopic, checked: boolean) {
    const next = checked
      ? [...new Set([...done, topic.id])]
      : done.filter((id) => id !== topic.id);
    setDone(next);
    writeTutorialProgress(accountKey, persistProgress, next);
  }

  function resetProgress() {
    setDone([]);
    writeTutorialProgress(accountKey, persistProgress, []);
  }

  function resetFilters() {
    setQuery("");
    setCategory("semua");
    setOpenTopicId(null);
  }

  return (
    <div className="page profile-page tutorial-page">
      <div className="page-head backtest-page-head">
        <button
          type="button"
          className="btn btn-ghost btn-backtest-back"
          onClick={() => {
            onBack();
            window.scrollTo({ top: 0, left: 0, behavior: "auto" });
          }}
        >
          <ChevronLeftIcon /> Kembali ke Profil
        </button>
      </div>

      <section className="card tutorial-hero" aria-labelledby="tutorial-title">
        <span className="tutorial-hero-icon" aria-hidden><HelpIcon /></span>
        <div className="tutorial-hero-main">
          <h1 id="tutorial-title" ref={headingRef} tabIndex={-1} className="page-title-big tutorial-title">
            Tutorial Tuyul Trader
          </h1>
          <p className="muted">
            Panduan lengkap berbahasa sederhana: mulai dari daftar, membuat bot Testnet,
            membaca hasil, keamanan akun, paket, pembayaran, sampai troubleshooting.
          </p>
          <div className="tutorial-hero-badges" aria-label="Ringkasan tutorial">
            <span>{TUTORIAL_TOPICS.length} topik</span>
            <span>{TUTORIAL_CATEGORIES.length} kategori</span>
            <span>Live masih terkunci</span>
          </div>
        </div>
      </section>

      <section className="card tutorial-progress-card" aria-label="Progres belajar">
        <div className="tutorial-progress-head">
          <div>
            <h2 className="card-title">Progres belajar</h2>
            <p className="muted small">
              {done.length} dari {TUTORIAL_TOPICS.length} topik ditandai sudah paham.
            </p>
          </div>
          <strong className="tutorial-progress-pct">{progressPct}%</strong>
        </div>
        <div
          className="bar-track tutorial-progress-track"
          role="progressbar"
          aria-label="Progres tutorial"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={progressPct}
        >
          <span className="bar-fill tutorial-progress-fill" style={{ width: `${progressPct}%` }} />
        </div>
        {done.length > 0 && (
          <button type="button" className="btn btn-ghost tutorial-reset-progress" onClick={resetProgress}>
            Atur ulang progres
          </button>
        )}
      </section>

      <section className="card tutorial-tools" aria-label="Cari dan saring tutorial">
        <label className="field search-field tutorial-search">
          <span>Cari tutorial</span>
          <SearchField
            value={query}
            onChange={setQuery}
            placeholder="Contoh: QRIS, TP SL, 2FA, bot tidak trading"
            ariaLabel="Cari tutorial"
          />
        </label>
        <div className="chip-row scroll-x tutorial-category-row" aria-label="Filter kategori tutorial">
          <button
            type="button"
            className={`chip${category === "semua" ? " chip-on" : ""}`}
            aria-pressed={category === "semua"}
            onClick={() => setCategory("semua")}
          >
            Semua
          </button>
          {TUTORIAL_CATEGORIES.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`chip${category === item.id ? " chip-on" : ""}`}
              aria-pressed={category === item.id}
              onClick={() => setCategory(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>
        <p className="muted small tutorial-result-count" aria-live="polite">
          Menampilkan {results.length} dari {TUTORIAL_TOPICS.length} topik.
        </p>
      </section>

      {results.length === 0 ? (
        <section className="card tutorial-empty" aria-label="Tutorial tidak ditemukan">
          <HelpIcon />
          <h2 className="card-title">Topik tidak ditemukan</h2>
          <p className="muted">Coba kata yang lebih pendek, misalnya “bot”, “QRIS”, “saldo”, atau “keamanan”.</p>
          <button type="button" className="btn btn-primary" onClick={resetFilters}>
            Tampilkan semua tutorial
          </button>
        </section>
      ) : (
        TUTORIAL_CATEGORIES.map((cat) => {
          const topics = results.filter((topic) => topic.category === cat.id);
          if (!topics.length) return null;
          return (
            <section key={cat.id} className="tutorial-category" aria-labelledby={`tutorial-cat-${cat.id}`}>
              <div className="tutorial-category-head">
                <h2 id={`tutorial-cat-${cat.id}`} className="section-title">{cat.label}</h2>
                <p className="muted small">{cat.description}</p>
              </div>
              <div className="tutorial-topic-list">
                {topics.map((topic) => {
                  const open = openTopicId === topic.id;
                  const panelId = `tutorial-panel-${topic.id}`;
                  const isDone = doneSet.has(topic.id);
                  return (
                    <article key={topic.id} className={`card tutorial-topic${open ? " is-open" : ""}${isDone ? " is-done" : ""}`}>
                      <h3 className="tutorial-topic-heading">
                        <button
                          type="button"
                          className="tutorial-topic-toggle"
                          aria-expanded={open}
                          aria-controls={panelId}
                          onClick={() => setOpenTopicId(open ? null : topic.id)}
                        >
                          <span className="tutorial-topic-check" aria-hidden>
                            {isDone ? <CheckIcon /> : <span>{TUTORIAL_TOPICS.indexOf(topic) + 1}</span>}
                          </span>
                          <span className="tutorial-topic-main">
                            <span className="tutorial-topic-title">{topic.title}</span>
                            <span className="tutorial-topic-summary">{topic.summary}</span>
                            {topic.badge && <span className="tutorial-topic-badge">{topic.badge}</span>}
                          </span>
                          <ChevronRightIcon className="tutorial-topic-chevron" />
                        </button>
                      </h3>
                      {open && (
                        <div id={panelId} className="tutorial-topic-panel">
                          <TutorialVisual kind={topic.visual} />
                          <ol className="tutorial-steps">
                            {topic.steps.map((step, index) => (
                              <li key={`${topic.id}-${index}`}>
                                <span className="tutorial-step-number" aria-hidden>{index + 1}</span>
                                <span>{step}</span>
                              </li>
                            ))}
                          </ol>
                          {topic.tips && topic.tips.length > 0 && (
                            <div className="tutorial-note tutorial-note-tip">
                              <strong>Tips</strong>
                              <ul>
                                {topic.tips.map((tip) => <li key={tip}>{tip}</li>)}
                              </ul>
                            </div>
                          )}
                          {topic.warning && (
                            <p className="tutorial-note tutorial-note-warning">
                              <WarningIcon className="inline-icon" /> {topic.warning}
                            </p>
                          )}
                          <div className="tutorial-done-row">
                            <CustomCheckbox
                              checked={isDone}
                              onChange={(checked) => toggleDone(topic, checked)}
                              ariaLabel={`Tandai topik ${topic.title} sudah paham`}
                            />
                            <span>Sudah paham topik ini</span>
                          </div>
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            </section>
          );
        })
      )}
    </div>
  );
}
