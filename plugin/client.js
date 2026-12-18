window.__ModuleLoader__.load({
  id: 'dsh-ascend-debug-toolkit',
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    const React = require('react');
    const h = React.createElement;
    const { useEffect, useRef, useState } = React;

    // Reuse DSH's native UI primitives (`Button`, `Input`, `Tag`, `Switch`); minimal fallback only for headless Node tests.
    let primitives = null;
    try {
      primitives = require('@deepseek-ai/dsh-client-ui-primitives/client');
    } catch {
      try {
        primitives = require('@deepseek-ai/dsh-client-ui-primitives');
      } catch {
        primitives = null;
      }
    }

    const Button = primitives?.Button || (({ variant: _v, size: _s, icon: _i, children, ...rest }) => h('button', rest, children));
    const Input = primitives?.Input || (({ icon: _i, ...rest }) => h('input', rest));
    const Tag = primitives?.Tag || (({ tone: _t, children, ...rest }) => h('span', rest, children));
    const SegmentedControl = primitives?.SegmentedControl || (({ id, value, options, onChange, label, disabled }) =>
      h(
        'div',
        { id, role: 'tablist', 'aria-label': label },
        ...(options || []).map((opt) =>
          h(
            'button',
            {
              key: opt.value,
              type: 'button',
              role: 'tab',
              'aria-selected': opt.value === value,
              disabled: disabled || opt.disabled,
              onClick: () => onChange && opt.value !== value && onChange(opt.value),
            },
            opt.label,
          ),
        ),
      ));
    const Switch = primitives?.Switch || (({ checked, onChange, label, disabled, title, className }) =>
      h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': Boolean(checked),
        'aria-label': label,
        title,
        disabled,
        className,
        onClick: () => onChange && onChange(!checked),
      }));

    const NS = 'ascendSourceStack.settings';
    const ROW_ID = 'ascend-source-stack';
    const ROW_KEY = `dsh-ascend-debug-toolkit#${ROW_ID}`;
    const JIT_NS = 'ascendJitHint.settings';
    const JIT_ROW_ID = 'jit-hint';
    const JIT_ROW_KEY = `dsh-ascend-debug-toolkit#${JIT_ROW_ID}`;
    const API_BASE = '/ascend-debug-toolkit';
    const JIT_API_BASE = '/ascend-debug-toolkit-jit';

    let cachedSourceStatus = null;
    let cachedJitRules = null;

    const JIT_RULES = ['sqliteDbSteer', 'structuredDataHint', 'largeLogTreeSteer'];

    const CONCURRENCY_OPTIONS = [
      { value: '8', label: '8' },
      { value: '16', label: '16' },
      { value: '24', label: '24' },
      { value: '32', label: '32' },
    ];

    const zh = {
      enableFirst: '请先返回插件页开启「只读全栈源码树」组件开关，再配置本地目录或同步仓库。',
      dirLabel: '本地根目录（包含 repos/ 与 models/）',
      dirPlaceholder: '选择或输入包含 repos/ 与 models/ 的父目录',
      chooseDir: '选择目录',
      saveDir: '保存',
      statusReady: '已就绪 · {{repos}} 源码仓 · {{models}} 模型仓',
      statusReadyReposOnly: '已就绪 · {{repos}} 源码仓',
      statusShallowWarn: '就绪 {{repos}} 源码 / {{models}} 模型 · {{shallow}} 仓待补全历史',
      statusEmpty: '目录存在 · 0 仓',
      statusMissing: '目录尚未创建',
      statusUnset: '未配置',
      syncLabel: '完整同步与更新',
      syncHint: '在该目录下完整克隆并增量更新内置源码仓（repos/，含完整历史、分支与标签）与零权重模型元数据仓（models/，仅拉取配置与量化描述等元数据）。',
      concurrencyLabel: '并发数',
      syncStart: '同步 / 更新',
      syncMissing: '仅补拉缺失项 ({{count}})',
      syncRetryFailed: '仅重试失败项 ({{count}})',
      syncRunning: '同步中…',
      syncCancel: '取消',
      syncCancelling: '正在取消…',
      syncProgress: '已完成 {{completed}} / {{total}}（新克隆 {{cloned}} · 更新 {{updated}} · 补全 {{repaired}} · 失败 {{failed}}）',
      syncRetrying: '正在低并发补跑失败仓（{{retryCompleted}} / {{retryTotal}}）…',
      syncCurrent: '正在并行处理 {{count}} 项：{{repos}}',
      syncDone: '同步完成：共 {{completed}}/{{total}} 个仓库（新克隆 {{cloned}}，更新 {{updated}}，补全 {{repaired}}，失败 {{failed}}）。',
      syncCancelled: '同步已取消（已完成 {{completed}}/{{total}}，未完成的临时目录已清理）。',
      syncFailed: '同步失败：{{error}}',
      saveFailed: '保存目录失败，请重试。',
      pickerError: '无法打开目录选择器。',
    };

    const en = {
      enableFirst: 'Enable the "Read-Only Source Stack" component on the plugin page first to configure or sync it.',
      dirLabel: 'Local root directory (contains repos/ and models/)',
      dirPlaceholder: 'Choose or type the parent directory containing repos/ and models/',
      chooseDir: 'Choose folder',
      saveDir: 'Save',
      statusReady: 'Ready · {{repos}} repos · {{models}} models',
      statusReadyReposOnly: 'Ready · {{repos}} repos',
      statusShallowWarn: '{{repos}} repos / {{models}} models · {{shallow}} incomplete history',
      statusEmpty: 'Directory exists · 0 repos',
      statusMissing: 'Not created yet',
      statusUnset: 'Not configured',
      syncLabel: 'Full sync & update',
      syncHint: 'Performs full-history Git clones and incremental updates for bundled source repositories (repos/, full history, branches, and tags) and zero-weight model metadata repositories (models/) under this directory.',
      concurrencyLabel: 'Concurrency',
      syncStart: 'Sync / Update',
      syncMissing: 'Sync missing ({{count}})',
      syncRetryFailed: 'Retry failed ({{count}})',
      syncRunning: 'Syncing…',
      syncCancel: 'Cancel',
      syncCancelling: 'Cancelling…',
      syncProgress: 'Completed {{completed}} / {{total}} (cloned {{cloned}} · updated {{updated}} · repaired {{repaired}} · failed {{failed}})',
      syncRetrying: 'Retrying failed repositories at low concurrency ({{retryCompleted}} / {{retryTotal}})…',
      syncCurrent: 'Active ({{count}}): {{repos}}',
      syncDone: 'Sync complete: {{completed}}/{{total}} repos (cloned {{cloned}}, updated {{updated}}, repaired {{repaired}}, failed {{failed}}).',
      syncCancelled: 'Sync cancelled ({{completed}}/{{total}} completed; incomplete temp dirs cleaned up).',
      syncFailed: 'Sync failed: {{error}}',
      saveFailed: 'Failed to save directory path.',
      pickerError: 'Failed to open directory picker.',
    };

    const jitZh = {
      enableFirst: '请先返回插件页开启「JIT 环境提示」组件开关，再调整规则配置。',
      saveFailed: '保存配置失败，请重试。',
      sqliteDbSteerTitle: 'SQLite 数据库查表引导',
      sqliteDbSteerDesc: '检测到直接读取或以临时脚本查询 SQLite 数据库时，引导改用 sqlite3 -readonly。',
      structuredDataHintTitle: '大结构化数据文件提示',
      structuredDataHintDesc: '读取大型 CSV、TSV、JSON、JSONL 或 NPZ 文件时，补充 Python 数据分析提示。',
      largeLogTreeSteerTitle: '大日志目录批量分析引导',
      largeLogTreeSteerDesc: '对大型日志目录反复串行扫描时，引导改用脚本批量索引（自动排除代码仓库与源码树）。',
    };

    const jitEn = {
      enableFirst: 'Enable the "JIT Hints" component on the plugin page first to configure individual rules.',
      saveFailed: 'Failed to save configuration.',
      sqliteDbSteerTitle: 'SQLite Database Query Steering',
      sqliteDbSteerDesc: 'Steers raw reads or ad-hoc script queries on SQLite databases to sqlite3 -readonly.',
      structuredDataHintTitle: 'Large Structured Data Hint',
      structuredDataHintDesc: 'Appends a Python data-analysis hint when reading large CSV, TSV, JSON, JSONL, or NPZ files.',
      largeLogTreeSteerTitle: 'Large Log Directory Batch Steering',
      largeLogTreeSteerDesc: 'Steers repeated serial scans over large log directories to batch script indexing (exempts Git repos and Source Stack).',
    };

    const LAYOUT_CSS = `
.adt-ss { display: flex; flex-direction: column; gap: 16px; }
.adt-ss-field { display: flex; flex-direction: column; gap: 8px; }
.adt-ss-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.adt-ss-label { font-size: 13px; font-weight: 500; color: var(--dsw-alias-label-primary, inherit); }
.adt-ss-desc { font-size: 12px; color: var(--dsw-alias-label-secondary, #8b949e); line-height: 1.5; }
.adt-ss-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.adt-ss-input { flex: 1; min-width: 240px; }
.adt-ss-progress { width: 100%; height: 6px; border-radius: 999px; background: var(--dsw-alias-border-l2, rgba(128,128,128,0.22)); overflow: hidden; }
.adt-ss-progress-bar { height: 100%; border-radius: 999px; background: var(--dsw-alias-state-business-primary, var(--dsw-alias-brand-primary, #2563eb)); transition: width 0.25s ease; }
.adt-ss-err { font-size: 12px; color: var(--dsw-alias-state-error-primary, #ef4444); }
.adt-ss-ok { font-size: 12px; color: var(--dsw-alias-state-success-primary, #10b981); }
.adt-ss-fail-list { display: flex; flex-direction: column; gap: 2px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; color: var(--dsw-alias-state-error-primary, #ef4444); }
.adt-ss-live-list { display: flex; flex-direction: column; gap: 2px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; color: var(--dsw-alias-label-secondary, #8b949e); }
.adt-jit-list { display: flex; flex-direction: column; gap: 12px; }
.adt-jit-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 12px 14px; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.2)); }
.adt-jit-text { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
`;

    function fmt(template, vars) {
      return String(template || '').replace(/\{\{(\w+)\}\}/g, (_, k) => String(vars[k] ?? ''));
    }

    function normalizeDirForCompare(p) {
      let s = String(p || '').trim();
      if (!s) return '';
      const isWinPath = /^[a-zA-Z]:/.test(s) || s.includes('\\');
      if (isWinPath) {
        s = s.replace(/\//g, '\\');
        if (s.length > 3) s = s.replace(/\\+$/, '');
        return s.toLowerCase();
      }
      if (s.length > 1) s = s.replace(/\/+$/, '');
      return s;
    }

    function sameDirPath(a, b) {
      const na = normalizeDirForCompare(a);
      const nb = normalizeDirForCompare(b);
      return Boolean(na) && na === nb;
    }

    async function fetchJson(url, options) {
      if (typeof globalThis.fetch !== 'function') return null;
      const res = await globalThis.fetch(url, {
        credentials: 'same-origin',
        headers: options?.body ? { 'Content-Type': 'application/json' } : undefined,
        ...options,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      return data;
    }

    function apiJson(path, options) {
      return fetchJson(`${API_BASE}${path}`, options);
    }

    function jitApiJson(path, options) {
      return fetchJson(`${JIT_API_BASE}${path}`, options);
    }

    function JitHintConfig({ view, t, useJitHintForm, setField }) {
      const isPage = view !== 'summary';
      const formState = useJitHintForm((s) => s) || { status: 'loading', writable: false, value: {} };
      const active = formState.status === 'ready';
      const writable = Boolean(formState.writable);
      const [rules, setRules] = useState(cachedJitRules || null);
      const [busyKey, setBusyKey] = useState(null);
      const [errorText, setErrorText] = useState(null);
      const mountedRef = useRef(true);

      useEffect(() => {
        mountedRef.current = true;
        return () => {
          mountedRef.current = false;
        };
      }, []);

      useEffect(() => {
        if (!isPage || !active || typeof globalThis.fetch !== 'function') return;
        let cancelled = false;
        jitApiJson('/config')
          .then((data) => {
            if (!cancelled && mountedRef.current && data?.rules) {
              cachedJitRules = data.rules;
              setRules(data.rules);
            }
          })
          .catch(() => {});
        return () => {
          cancelled = true;
        };
      }, [isPage, active]);

      if (!isPage) return null;
      if (!active) {
        return h('div', { className: 'adt-ss-desc' }, t('enableFirst'));
      }

      const currentRule = (key) => {
        if (rules && typeof rules[key] === 'boolean') return rules[key];
        return formState.value?.[key] !== false;
      };

      const toggleRule = async (key, next) => {
        if (!writable || busyKey) return;
        const boolVal = Boolean(next);
        const prevRules = rules;
        const optimistic = {
          sqliteDbSteer: currentRule('sqliteDbSteer'),
          structuredDataHint: currentRule('structuredDataHint'),
          largeLogTreeSteer: currentRule('largeLogTreeSteer'),
          [key]: boolVal,
        };
        setBusyKey(key);
        setErrorText(null);
        if (typeof globalThis.fetch === 'function') {
          cachedJitRules = optimistic;
          setRules(optimistic);
          try {
            const resp = await jitApiJson('/config', {
              method: 'POST',
              body: JSON.stringify({ [key]: boolVal }),
            });
            if (mountedRef.current && resp?.rules) {
              cachedJitRules = resp.rules;
              setRules(resp.rules);
            }
          } catch {
            if (mountedRef.current) {
              cachedJitRules = prevRules;
              setRules(prevRules);
              setErrorText(t('saveFailed'));
            }
          } finally {
            if (mountedRef.current) setBusyKey(null);
          }
          return;
        }
        try {
          const ok = await Promise.resolve(setField(key, boolVal));
          if (ok === false) setErrorText(t('saveFailed'));
        } catch {
          setErrorText(t('saveFailed'));
        } finally {
          if (mountedRef.current) setBusyKey(null);
        }
      };

      return h(
        'div',
        { className: 'adt-jit-list' },
        h('style', null, LAYOUT_CSS),
        ...JIT_RULES.map((key) => {
          const checked = currentRule(key);
          const label = t(`${key}Title`);
          const desc = t(`${key}Desc`);
          return h(
            'div',
            { key, className: 'adt-jit-row' },
            h(
              'div',
              { className: 'adt-jit-text' },
              h('span', { className: 'adt-ss-label' }, label),
              h('span', { className: 'adt-ss-desc' }, desc),
            ),
            h(Switch, {
              checked,
              label,
              disabled: !writable || busyKey === key,
              onChange: (next) => toggleRule(key, next),
            }),
          );
        }),
        errorText ? h('div', { role: 'alert', className: 'adt-ss-err' }, errorText) : null,
      );
    }

    function SourceStackConfig({ view, t, useSourceStackForm, setField, renderFactorySlot }) {
      const isPage = view !== 'summary';
      const formState = useSourceStackForm((s) => s) || { status: 'loading', writable: false, value: {} };
      const active = formState.status === 'ready';
      const writable = Boolean(formState.writable);
      const formConfiguredDir = String(formState.value?.sourceStackDir || '');
      const formConfiguredConcurrency = Number(formState.value?.syncConcurrency) || 16;

      const [status, setStatus] = useState(cachedSourceStatus);
      const configuredDir = status && typeof status.configuredDir === 'string'
        ? status.configuredDir
        : formConfiguredDir;
      const configuredConcurrency = Number(status?.syncConcurrency) || formConfiguredConcurrency;

      const [dirDraft, setDirDraft] = useState(configuredDir || cachedSourceStatus?.envDir || '');
      const [concurrency, setConcurrency] = useState(configuredConcurrency);
      const [dirDirty, setDirDirty] = useState(false);
      const [saving, setSaving] = useState(false);
      const [pickerOpen, setPickerOpen] = useState(false);
      const [errorText, setErrorText] = useState(null);
      const autoSavedRef = useRef(null);
      const mountedRef = useRef(true);
      const statusReqSeqRef = useRef(0);
      const pollInFlightRef = useRef(false);
      const dirDraftRef = useRef(dirDraft);
      dirDraftRef.current = dirDraft;

      useEffect(() => {
        mountedRef.current = true;
        return () => {
          mountedRef.current = false;
        };
      }, []);

      const applyStatus = (updater) => {
        setStatus((prev) => {
          const next = typeof updater === 'function' ? updater(prev) : updater;
          if (next) cachedSourceStatus = next;
          return next;
        });
      };

      const fetchStatus = async (probeDir) => {
        if (!isPage || !active) return null;
        const seq = ++statusReqSeqRef.current;
        try {
          const qs = probeDir ? `?dir=${encodeURIComponent(probeDir)}` : '';
          const data = await apiJson(`/status${qs}`);
          if (mountedRef.current && seq === statusReqSeqRef.current && data) {
            applyStatus(data);
          }
          return data;
        } catch (err) {
          if (mountedRef.current && seq === statusReqSeqRef.current) {
            setErrorText(String(err?.message || err));
          }
          return null;
        }
      };

      const persistSourceConfig = async (patch) => {
        if (typeof globalThis.fetch === 'function') {
          const resp = await apiJson('/config', {
            method: 'POST',
            body: JSON.stringify(patch),
          });
          if (mountedRef.current && resp) {
            applyStatus((prev) => ({
              ...(prev || {}),
              ...(typeof resp.configuredDir === 'string' ? { configuredDir: resp.configuredDir } : {}),
              ...(typeof resp.resolvedConfiguredDir === 'string'
                ? { resolvedConfiguredDir: resp.resolvedConfiguredDir }
                : {}),
              ...(Number.isFinite(Number(resp.syncConcurrency))
                ? { syncConcurrency: Number(resp.syncConcurrency) }
                : {}),
            }));
          }
          return true;
        }
        for (const [k, v] of Object.entries(patch)) {
          const ok = await Promise.resolve(setField(k, v));
          if (ok === false) return false;
        }
        return true;
      };

      useEffect(() => {
        if (!isPage) return;
        if (!dirDirty) {
          setDirDraft(configuredDir || status?.envDir || '');
        }
      }, [isPage, configuredDir, status?.envDir, dirDirty]);

      useEffect(() => {
        if (!isPage) return;
        setConcurrency(configuredConcurrency);
      }, [isPage, configuredConcurrency]);

      useEffect(() => {
        if (!isPage || !active) return;
        fetchStatus();
      }, [isPage, active]);

      const sync = status?.sync || { status: 'idle' };
      const isCancelling = sync.status === 'cancelling';
      const isSyncing = sync.status === 'running' || isCancelling;

      useEffect(() => {
        if (!isPage || !active || !isSyncing) return undefined;
        pollInFlightRef.current = false;
        const timer = setInterval(() => {
          if (pollInFlightRef.current) return;
          pollInFlightRef.current = true;
          Promise.resolve(fetchStatus(dirDraftRef.current || configuredDir)).finally(() => {
            pollInFlightRef.current = false;
          });
        }, isCancelling ? 300 : 1000);
        return () => {
          clearInterval(timer);
          pollInFlightRef.current = false;
        };
      }, [isPage, active, isSyncing, isCancelling, configuredDir]);

      useEffect(() => {
        if (
          !isPage
          || !active
          || sync.status !== 'completed'
          || !sync.targetDir
          || !sync.finishedAt
          || autoSavedRef.current === sync.finishedAt
        ) {
          return;
        }
        const alreadyConfigured = sameDirPath(configuredDir, sync.targetDir)
          || (Boolean(configuredDir.trim()) && sameDirPath(status?.resolvedConfiguredDir, sync.targetDir));

        if (!alreadyConfigured) {
          if (!writable) return;
          autoSavedRef.current = sync.finishedAt;
          setDirDraft(sync.targetDir);
          setDirDirty(false);
          persistSourceConfig({ sourceStackDir: sync.targetDir })
            .then(() => {
              if (!sameDirPath(status?.sourceStack?.path, sync.targetDir)) {
                return fetchStatus(sync.targetDir);
              }
              return null;
            })
            .catch(() => {});
          return;
        }

        autoSavedRef.current = sync.finishedAt;
        if (dirDirty) {
          setDirDraft(configuredDir || sync.targetDir);
          setDirDirty(false);
        }
        if (!sameDirPath(status?.sourceStack?.path, sync.targetDir)) {
          fetchStatus(sync.targetDir);
        }
      }, [
        isPage,
        active,
        writable,
        configuredDir,
        dirDirty,
        status?.resolvedConfiguredDir,
        status?.sourceStack?.path,
        sync.status,
        sync.targetDir,
        sync.finishedAt,
      ]);

      if (!isPage) return null;
      if (!active) {
        return h('div', { className: 'adt-ss-desc' }, t('enableFirst'));
      }

      const saveDir = async (nextDir) => {
        if (!writable || saving) return;
        const trimmed = nextDir.trim();
        if (sameDirPath(trimmed, configuredDir) || (!trimmed && !configuredDir.trim())) {
          setDirDirty(false);
          await fetchStatus(trimmed);
          return;
        }
        setSaving(true);
        setErrorText(null);
        try {
          const ok = await persistSourceConfig({ sourceStackDir: trimmed });
          if (ok === false) {
            setErrorText(t('saveFailed'));
          } else {
            setDirDirty(false);
            await fetchStatus(trimmed);
          }
        } catch {
          setErrorText(t('saveFailed'));
        } finally {
          if (mountedRef.current) setSaving(false);
        }
      };

      const updateConcurrency = async (nextStr) => {
        const nextNum = Number(nextStr) || 16;
        if (nextNum === concurrency && nextNum === configuredConcurrency) return;
        setConcurrency(nextNum);
        if (!writable || nextNum === configuredConcurrency) return;
        try {
          await persistSourceConfig({ syncConcurrency: nextNum });
        } catch {
          // keep local selection even if write fails
        }
      };

      const startSync = async (mode = 'all', slugs = undefined) => {
        const target = (dirDraft || configuredDir || status?.suggestedDir || '').trim();
        if (!target) return;
        setErrorText(null);
        try {
          const payload = { targetDir: target, concurrency, mode };
          if (Array.isArray(slugs) && slugs.length > 0) payload.slugs = slugs;
          const resp = await apiJson('/sync/start', {
            method: 'POST',
            body: JSON.stringify(payload),
          });
          if (resp?.sync) applyStatus((prev) => (prev ? { ...prev, sync: resp.sync } : prev));
        } catch (err) {
          setErrorText(String(err?.message || err));
        }
      };

      const cancelSync = async () => {
        if (isCancelling) return;
        applyStatus((prev) => (prev?.sync ? { ...prev, sync: { ...prev.sync, status: 'cancelling' } } : prev));
        try {
          const resp = await apiJson('/sync/cancel', { method: 'POST', body: '{}' });
          if (resp?.sync) applyStatus((prev) => (prev ? { ...prev, sync: resp.sync } : prev));
        } catch {
          // ignore
        }
      };

      const info = status?.sourceStack;
      const pct = sync.total > 0 ? Math.min(100, Math.round((sync.completed / sync.total) * 100)) : 0;
      const totalShallow = (info?.shallowRepos || 0) + (info?.shallowModels || 0);
      const totalReady = (info?.totalRepos || 0) + (info?.totalModels || 0);

      const badge = !info || !info.path
        ? h(Tag, { tone: 'neutral' }, t('statusUnset'))
        : !info.exists
          ? h(Tag, { tone: 'warning' }, t('statusMissing'))
          : totalShallow > 0
            ? h(Tag, { tone: 'warning' }, fmt(t('statusShallowWarn'), {
                repos: info.totalRepos || 0,
                models: info.totalModels || 0,
                shallow: totalShallow,
              }))
            : info.totalModels > 0
              ? h(Tag, { tone: 'success' }, fmt(t('statusReady'), { repos: info.totalRepos || 0, models: info.totalModels || 0 }))
              : totalReady > 0
                ? h(Tag, { tone: 'success' }, fmt(t('statusReadyReposOnly'), { repos: info.totalRepos || 0 }))
                : h(Tag, { tone: 'warning' }, t('statusEmpty'));

      return h(
        'div',
        { className: 'adt-ss' },
        h('style', null, LAYOUT_CSS),
        h(
          'div',
          { className: 'adt-ss-field' },
          h(
            'div',
            { className: 'adt-ss-head' },
            h('span', { className: 'adt-ss-label' }, t('dirLabel')),
            badge,
          ),
          h(
            'div',
            { className: 'adt-ss-row' },
            h(Input, {
              type: 'text',
              className: 'adt-ss-input',
              'aria-label': t('dirLabel'),
              value: dirDraft,
              disabled: !writable || saving || isSyncing,
              placeholder: status?.suggestedDir ? `${t('dirPlaceholder')} (${status.suggestedDir})` : t('dirPlaceholder'),
              onChange: (ev) => {
                setDirDraft(ev.target.value);
                setDirDirty(true);
              },
              onKeyDown: (ev) => {
                if (ev.key === 'Enter' && dirDirty) {
                  ev.preventDefault();
                  saveDir(dirDraft);
                }
              },
            }),
            renderFactorySlot
              ? h(
                  Button,
                  {
                    type: 'button',
                    variant: 'outline',
                    size: 'sm',
                    disabled: !writable || saving || isSyncing,
                    onClick: () => setPickerOpen(true),
                  },
                  t('chooseDir'),
                )
              : null,
            dirDirty
              ? h(
                  Button,
                  {
                    type: 'button',
                    variant: 'primary',
                    size: 'sm',
                    disabled: !writable || saving || isSyncing,
                    onClick: () => saveDir(dirDraft),
                  },
                  t('saveDir'),
                )
              : null,
          ),
        ),
        h(
          'div',
          { className: 'adt-ss-field' },
          h('span', { className: 'adt-ss-label' }, t('syncLabel')),
          h('span', { className: 'adt-ss-desc' }, t('syncHint')),
          h(
            'div',
            { className: 'adt-ss-row' },
            h('span', { className: 'adt-ss-desc' }, t('concurrencyLabel')),
            h(SegmentedControl, {
              id: 'adt-ss-concurrency',
              label: t('concurrencyLabel'),
              value: String(CONCURRENCY_OPTIONS.some((o) => o.value === String(concurrency)) ? concurrency : 16),
              options: CONCURRENCY_OPTIONS,
              disabled: !writable || isSyncing,
              onChange: updateConcurrency,
            }),
            h(
              Button,
              {
                type: 'button',
                variant: 'primary',
                size: 'sm',
                disabled: !writable || isSyncing,
                onClick: () => startSync('all'),
              },
              isSyncing ? t('syncRunning') : t('syncStart'),
            ),
            !isSyncing && (sync.failedSlugs?.length || sync.failures?.length) > 0
              ? h(
                  Button,
                  {
                    type: 'button',
                    variant: 'outline',
                    size: 'sm',
                    disabled: !writable,
                    onClick: () =>
                      startSync(
                        'failed',
                        sync.failedSlugs?.length ? sync.failedSlugs : sync.failures.map((f) => f.slug),
                      ),
                  },
                  fmt(t('syncRetryFailed'), { count: sync.failedSlugs?.length || sync.failures.length }),
                )
              : null,
            !isSyncing && (status?.missingCount || 0) > 0 && totalReady > 0
              ? h(
                  Button,
                  {
                    type: 'button',
                    variant: 'outline',
                    size: 'sm',
                    disabled: !writable,
                    onClick: () => startSync('missing'),
                  },
                  fmt(t('syncMissing'), { count: status.missingCount }),
                )
              : null,
            isSyncing
              ? h(
                  Button,
                  { type: 'button', variant: 'outline', size: 'sm', disabled: isCancelling, onClick: cancelSync },
                  isCancelling ? t('syncCancelling') : t('syncCancel'),
                )
              : null,
          ),
          isSyncing
            ? h(
                'div',
                { className: 'adt-ss-field' },
                h('div', { className: 'adt-ss-progress' }, h('div', { className: 'adt-ss-progress-bar', style: { width: `${pct}%` } })),
                h('span', { className: 'adt-ss-desc' }, fmt(t('syncProgress'), sync)),
                sync.retrying
                  ? h('span', { className: 'adt-ss-desc' }, fmt(t('syncRetrying'), sync))
                  : null,
                sync.currentRepos?.length > 0
                  ? h(
                      'div',
                      { className: 'adt-ss-live-list' },
                      ...sync.currentRepos.slice(0, 6).map((slug) => {
                        const prog = sync.repoProgress?.[slug];
                        return h('div', { key: slug }, prog ? `${slug} — ${prog}` : slug);
                      }),
                      sync.currentRepos.length > 6
                        ? h('div', { key: '__more__' }, `+${sync.currentRepos.length - 6} …`)
                        : null,
                    )
                  : null,
              )
            : null,
          sync.status === 'completed' ? h('div', { className: 'adt-ss-ok' }, fmt(t('syncDone'), sync)) : null,
          sync.status === 'cancelled' ? h('div', { className: 'adt-ss-err' }, fmt(t('syncCancelled'), sync)) : null,
          sync.status === 'failed'
            ? h('div', { className: 'adt-ss-err' }, fmt(t('syncFailed'), { error: sync.error || 'unknown' }))
            : null,
          sync.failures?.length > 0
            ? h(
                'div',
                { className: 'adt-ss-fail-list' },
                ...sync.failures.slice(0, 8).map((f) => h('div', { key: f.slug }, `${f.slug}: ${f.error}`)),
              )
            : null,
        ),
        errorText ? h('div', { role: 'alert', className: 'adt-ss-err' }, errorText) : null,
        renderFactorySlot
          ? renderFactorySlot(
              'directory.browser',
              {
                open: pickerOpen,
                busy: saving,
                onPicked: (picked) => {
                  setPickerOpen(false);
                  if (picked) {
                    setDirDraft(picked);
                    saveDir(picked);
                  }
                },
                onCancel: () => setPickerOpen(false),
                onError: (err) => {
                  setPickerOpen(false);
                  setErrorText(String(err?.message || err || t('pickerError')));
                },
              },
              { fallback: null },
            )
          : null,
      );
    }

    const inject = ['slots', 'locale', 'configForms'];

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-ascend-debug-toolkit: source-stack locale');
      ctx.effect(() => ctx.locale.register(JIT_NS, { zh: jitZh, en: jitEn }), 'dsh-ascend-debug-toolkit: jit-hint locale');

      const sourceForm = ctx.configForms.get(ROW_ID);
      ctx.slots.inject('plugins.row.config', () =>
        ctx.slots.register(
          {
            name: 'plugins.row.config',
            key: ROW_KEY,
            locale: NS,
            inject: () => ({
              hooks: { sourceStackForm: sourceForm },
              setField: (key, value) => sourceForm.set(key, value),
            }),
          },
          SourceStackConfig,
        ),
      );

      const jitForm = ctx.configForms.get(JIT_ROW_ID);
      ctx.slots.inject('plugins.row.config', () =>
        ctx.slots.register(
          {
            name: 'plugins.row.config',
            key: JIT_ROW_KEY,
            locale: JIT_NS,
            inject: () => ({
              hooks: { jitHintForm: jitForm },
              setField: (key, value) => jitForm.set(key, value),
            }),
          },
          JitHintConfig,
        ),
      );
    }

    exports.NS = NS;
    exports.ROW_ID = ROW_ID;
    exports.ROW_KEY = ROW_KEY;
    exports.JIT_NS = JIT_NS;
    exports.JIT_ROW_ID = JIT_ROW_ID;
    exports.JIT_ROW_KEY = JIT_ROW_KEY;
    exports.inject = inject;
    exports.apply = apply;
    return module.exports;
  },
});
