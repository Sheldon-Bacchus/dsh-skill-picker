/**
 * MCP Tab inside the unified ⚡ workbench panel.
 *
 * Consumes `GET /mcp-connector/slash-catalog?sessionId=<id>` (fail-closed when
 * `sessionId` is missing, with immediate clear + AbortController + seq guard on
 * session switching) and organizes:
 * 1. 「领域一键组」(5 `@领域` aliases)
 * 2. 「当前会话已开 / 常驻」(always-injected or session-activated servers)
 * 3. 「全部服务」(all enabled servers, plus per-tool「可用」vs「可为本会话启用」
 *    with single-tool「在本会话使用」/「移除」backed by C1 endpoints)
 *
 * Clicking any group/server row inserts `/mcp <target> ` into the composer and
 * restores focus/caret; clicking「在本会话使用」calls
 * `POST /mcp-connector/session-tool-grant` for that exact single tool only.
 *
 * @module dsh-skill-picker/client/mcp-tab
 */

import React, { Fragment, useCallback, useEffect, useRef, useState } from 'react'
import {
  applyMcpScopeChange,
  canRevokeMcpTool,
  classifyMcpServerTools,
  createMcpStatusSubscription,
  fetchMcpSlashCatalog,
  peekMcpCatalog,
  formatMcpConnectionState,
  formatMcpStatusText,
  formatMcpToolStatusLabel,
  formatMcpUnavailableReason,
  getMcpServerActionState,
  grantMcpSessionTool,
  isMcpToolEnableable,
  mcpPinyinText,
  revokeMcpSessionTool,
  setMcpInjectionMode,
  setMcpToolAlways,
} from './mcp-slash-source.js'
import { performanceMark } from './panel-loading.js'

const FONT_FAMILY = 'var(--dsw-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Helvetica Neue", Helvetica, Arial, sans-serif)'

const sectionHeaderStyle = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  padding: '6px 10px 2px',
  color: 'var(--dsw-alias-label-tertiary, #8a94a6)',
  fontFamily: FONT_FAMILY,
  fontSize: '14px',
  fontWeight: 400,
  lineHeight: '24px',
}

const rowButtonStyle = {
  display: 'flex',
  flexDirection: 'row',
  alignItems: 'center',
  gap: '8px',
  width: '100%',
  padding: '7px 10px',
  border: 'none',
  borderRadius: '8px',
  background: 'transparent',
  color: 'var(--dsw-alias-label-primary, #e6ebf2)',
  cursor: 'pointer',
  textAlign: 'left',
  fontFamily: FONT_FAMILY,
  fontSize: '14px',
  lineHeight: '22px',
  fontWeight: 400,
}

const titleStyle = {
  fontFamily: FONT_FAMILY,
  fontSize: '14px',
  fontWeight: 400,
  lineHeight: '22px',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
}

const subtitleStyle = {
  color: 'var(--dsw-alias-label-tertiary, #8a94a6)',
  fontFamily: FONT_FAMILY,
  fontSize: '12px',
  lineHeight: '16px',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  maxWidth: '100%',
}

const badgeStyle = {
  flex: 'none',
  fontSize: '11px',
  lineHeight: '16px',
  padding: '1px 6px',
  borderRadius: '999px',
  border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.3))',
  color: 'var(--dsw-alias-label-tertiary, #8a94a6)',
  whiteSpace: 'nowrap',
}

const dropChipStyle = {
  flex: 'none',
  fontSize: '11px',
  lineHeight: '16px',
  padding: '1px 7px',
  borderRadius: '999px',
  border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.4))',
  background: 'transparent',
  color: 'var(--dsw-alias-label-secondary, #c9d2e0)',
  cursor: 'pointer',
  whiteSpace: 'nowrap',
}

const actionChipPrimaryStyle = {
  ...dropChipStyle,
  borderColor: 'var(--dsw-alias-border-l1, rgba(76,201,240,0.45))',
  color: 'var(--dsw-alias-brand-primary, #4cc9f0)',
}

const toolGroupBoxStyle = {
  margin: '0 8px 6px 16px',
  padding: '4px 8px',
  borderLeft: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.25))',
  display: 'flex',
  flexDirection: 'column',
  gap: '4px',
}

const toolSubHeaderStyle = {
  fontSize: '11px',
  lineHeight: '16px',
  color: 'var(--dsw-alias-label-tertiary, #8a94a6)',
  padding: '2px 0',
}

const toolRowStyle = {
  display: 'flex',
  alignItems: 'center',
  gap: '6px',
  padding: '3px 4px',
  borderRadius: '6px',
}

const noticeStyle = {
  margin: '0 8px 6px',
  padding: '5px 10px',
  borderRadius: '8px',
  fontSize: '12px',
  lineHeight: '18px',
  background: 'var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.12))',
  color: 'var(--dsw-alias-label-secondary, #b6bfcc)',
}

const statusMessageStyle = {
  padding: '12px',
  color: 'var(--dsw-alias-label-tertiary, #8a94a6)',
  fontFamily: FONT_FAMILY,
  fontSize: '13px',
}

function matchText(text, q) {
  if (!q) return true
  const raw = String(text ?? '').toLowerCase()
  if (raw.includes(q)) return true
  return mcpPinyinText(raw).includes(q)
}

function normalizeSid(sessionId) {
  return typeof sessionId === 'string' ? sessionId.trim() : ''
}

function initialCatalogState(sid) {
  const cached = peekMcpCatalog(sid)
  if (cached) return { ...cached, loading: false, error: '' }
  return {
    loading: sid !== '',
    ok: false,
    workspaceId: null,
    supportsToolAlways: false,
    groups: [],
    servers: [],
    disabledServers: [],
    error: sid === '' ? '无法取得当前会话 MCP 列表（缺少会话 ID）' : '',
  }
}

export function McpTab({ sessionId, query, recommended = [], onInsert, listStyle }) {
  const sid = normalizeSid(sessionId)
  const [state, setState] = useState(() => initialCatalogState(sid))
  const [expandedServers, setExpandedServers] = useState({})
  const [busyToolKey, setBusyToolKey] = useState('')
  const [busyServerKey, setBusyServerKey] = useState('')
  const [recentlyGranted, setRecentlyGranted] = useState({})
  const [notice, setNotice] = useState(undefined)

  const activeSidRef = useRef(sid)
  const requestSeqRef = useRef(0)
  const abortRef = useRef(null)

  const loadCatalog = useCallback((targetSid, force = false) => {
    abortRef.current?.abort()
    const seq = ++requestSeqRef.current
    if (!targetSid) {
      abortRef.current = null
      setState({
        loading: false,
        ok: false,
        workspaceId: null,
        supportsToolAlways: false,
        groups: [],
        servers: [],
        disabledServers: [],
        error: '无法取得当前会话 MCP 列表（缺少会话 ID）',
      })
      return
    }
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    abortRef.current = controller
    setState((prev) => ({
      ...prev,
      loading: true,
      error: '',
    }))
    void fetchMcpSlashCatalog(targetSid, { force, signal: controller?.signal }).then((res) => {
      // An internal timeout also aborts our controller; only a real external
      // cancellation (unmount / session switch) may swallow the result — a
      // timeout must render as a retryable error instead of a stuck spinner.
      if (controller?.signal.aborted && res?.timedOut !== true) return
      if (res?.aborted === true && res?.timedOut !== true) return
      if (seq !== requestSeqRef.current || activeSidRef.current !== targetSid) return
      if (res.sessionId && res.sessionId !== targetSid) return
      setState({
        loading: false,
        ok: res.ok,
        workspaceId: res.ok ? (res.workspaceId ?? null) : null,
        supportsToolAlways: res.ok && res.supportsToolAlways === true,
        groups: res.ok ? res.groups : [],
        servers: res.ok ? res.servers : [],
        disabledServers: res.ok ? (res.disabledServers ?? []) : [],
        error: res.error || '',
      })
    })
  }, [])

  useEffect(() => {
    activeSidRef.current = sid
    setNotice(undefined)
    setBusyToolKey('')
    setBusyServerKey('')
    setRecentlyGranted({})
    setExpandedServers({})
    const initial = initialCatalogState(sid)
    setState(initial)
    if (initial.ok) return () => abortRef.current?.abort()
    if (sid !== '') {
      loadCatalog(sid)
    } else {
      abortRef.current?.abort()
      requestSeqRef.current += 1
    }
    return () => {
      abortRef.current?.abort()
    }
  }, [sid, loadCatalog])

  // Subscribe to `/mcp-connector/events` ONLY while McpTab is mounted and visible.
  useEffect(() => {
    if (!sid) return undefined
    const subscription = createMcpStatusSubscription({
      sessionId: sid,
      active: true,
      onReload: () => {
        if (activeSidRef.current === sid) loadCatalog(sid, true)
      },
    })
    return () => {
      subscription.dispose()
    }
  }, [sid, loadCatalog])

  const handleGrantTool = async (server, tool) => {
    if (!sid) {
      setNotice({ kind: 'err', text: '无法取得当前会话 MCP 列表（缺少会话 ID）' })
      return
    }
    if (!isMcpToolEnableable(tool)) {
      setNotice({ kind: 'err', text: '该工具当前仅缓存或未观测，不能在本会话启用' })
      return
    }
    const connectionKey = String(server?.connectionKey ?? '').trim()
    const publicName = String(tool?.publicName ?? '').trim()
    const toolKey = `${connectionKey}::${publicName}`
    const targetSid = sid
    setBusyToolKey(toolKey)
    setNotice(undefined)
    const res = await grantMcpSessionTool({
      sessionId: targetSid,
      connectionKey,
      publicName,
    })
    if (activeSidRef.current !== targetSid) return
    setBusyToolKey('')
    if (!res.ok) {
      setNotice({ kind: 'err', text: res.error || '单工具启用失败' })
      return
    }
    setRecentlyGranted((prev) => ({ ...prev, [toolKey]: true }))
    setNotice({ kind: 'ok', text: `已为本会话启用 ${tool.toolName || publicName} · 下一次请求生效` })
    loadCatalog(targetSid)
  }

  const handleRevokeTool = async (server, tool) => {
    if (!sid) {
      setNotice({ kind: 'err', text: '无法取得当前会话 MCP 列表（缺少会话 ID）' })
      return
    }
    const connectionKey = String(server?.connectionKey ?? '').trim()
    const publicName = String(tool?.publicName ?? '').trim()
    const toolKey = `${connectionKey}::${publicName}`
    const targetSid = sid
    setBusyToolKey(toolKey)
    setNotice(undefined)
    const res = await revokeMcpSessionTool({
      sessionId: targetSid,
      connectionKey,
      publicName,
    })
    if (activeSidRef.current !== targetSid) return
    setBusyToolKey('')
    if (!res.ok) {
      setNotice({ kind: 'err', text: res.error || '移除工具授权失败' })
      return
    }
    setRecentlyGranted((prev) => {
      const next = { ...prev }
      delete next[toolKey]
      return next
    })
    setNotice({ kind: 'ok', text: `已移除本会话工具 ${tool.toolName || publicName}（下一次请求生效）` })
    loadCatalog(targetSid)
  }

  const handleToggleServerMode = async (server) => {
    const connectionKey = String(server?.connectionKey ?? '').trim()
    if (!connectionKey) return
    const nextMode = server?.injectionMode === 'always' ? 'session' : 'always'
    const targetSid = sid
    setBusyServerKey(connectionKey)
    setNotice(undefined)
    const res = await setMcpInjectionMode({ connectionKey, mode: nextMode })
    if (activeSidRef.current !== targetSid) return
    setBusyServerKey('')
    if (!res.ok) {
      setNotice({ kind: 'err', text: res.error || '切换 MCP 注入模式失败' })
      return
    }
    setNotice({
      kind: 'ok',
      text: `${server.serverName} ${nextMode === 'always' ? '已设为自动注入' : '已改为指令触发（按会话）'}`,
    })
    loadCatalog(targetSid)
  }

  const handleSwitchServerScope = async (server, targetAction) => {
    const connectionKey = String(server?.connectionKey ?? '').trim()
    if (!connectionKey) return
    const targetSid = sid
    setBusyServerKey(connectionKey)
    setNotice(undefined)
    const res = await applyMcpScopeChange({
      connectionKey,
      currentScope: server?.scope,
      targetAction,
      workspaceId: state.workspaceId,
      confirmOverwrite: (projects) => {
        if (typeof window?.confirm !== 'function') return false
        return window.confirm(
          `${server.serverName} 当前已绑定多个项目（${projects.join('、')}）。\n\n`
          + `点击「确定」将替换为仅目标作用域；点击「取消」将保留现有项目绑定并追加（copy 模式）。`,
        )
      },
    })
    if (activeSidRef.current !== targetSid) return
    setBusyServerKey('')
    if (!res.ok) {
      setNotice({ kind: 'err', text: res.error || '切换 MCP 作用域失败' })
      return
    }
    setNotice({
      kind: 'ok',
      text: res.message || `${server.serverName} 作用域已更新`,
    })
    loadCatalog(targetSid)
  }

  const handleToggleToolAlways = async (server, tool) => {
    if (!sid) return
    const connectionKey = String(server?.connectionKey ?? '').trim()
    const publicName = String(tool?.publicName ?? '').trim()
    const toolKey = `${connectionKey}::${publicName}`
    const nextAlways = tool?.alwaysOverride !== true
    const targetSid = sid
    setBusyToolKey(toolKey)
    setNotice(undefined)
    const res = await setMcpToolAlways({ connectionKey, publicName, always: nextAlways })
    if (activeSidRef.current !== targetSid) return
    setBusyToolKey('')
    if (!res.ok) {
      setNotice({ kind: 'err', text: res.error || '切换单工具自动注入失败' })
      return
    }
    setNotice({
      kind: 'ok',
      text: `${tool.toolName || publicName} ${nextAlways ? '已设为单工具自动注入' : '已取消单工具自动注入'}`,
    })
    loadCatalog(targetSid)
  }

  // Marks only fire once catalog data is actually committed and rendered, so
  // they distinguish real data from the loading placeholder and error view.
  useEffect(() => {
    if (!state.ok) return
    performanceMark('render:mcp-data', {
      sessionId: sid,
      groups: state.groups.length,
      servers: state.servers.length,
      tools: state.servers.reduce((sum, server) => sum + (Array.isArray(server?.tools) ? server.tools.length : 0), 0),
      loading: state.loading,
    })
  }, [sid, state.ok, state.loading, state.groups, state.servers])

  const disabledServerCount = Array.isArray(state.disabledServers) ? state.disabledServers.length : 0

  if (state.loading && state.groups.length === 0 && state.servers.length === 0 && disabledServerCount === 0) {
    return (
      <div data-dsh-mcp-state="loading" data-dsh-mcp-session={sid} style={statusMessageStyle}>
        加载 MCP 目录中…
      </div>
    )
  }

  if (!state.ok && state.groups.length === 0 && state.servers.length === 0 && disabledServerCount === 0) {
    const errText = state.error.includes('无法取得当前会话 MCP 列表')
      ? state.error
      : state.error
        ? `无法取得当前会话 MCP 列表（${state.error}）`
        : '无法取得当前会话 MCP 列表'
    return (
      <div data-dsh-mcp-state="error" data-dsh-mcp-session={sid} style={statusMessageStyle}>
        {errText}
      </div>
    )
  }

  const q = String(query ?? '').trim().toLowerCase()
  const enabledServers = state.servers.filter((s) => s?.enabled !== false)
  const disabledServers = (Array.isArray(state.disabledServers) ? state.disabledServers : [])
    .filter((s) => s && String(s.serverName ?? '').trim() !== '')
  const unavailableMembersOf = (group) => (Array.isArray(group?.unavailableMembers) ? group.unavailableMembers : [])
    .map((member) => ({
      serverName: String(member?.serverName ?? '').trim(),
      reason: String(member?.reason ?? '').trim() || 'unavailable',
    }))
    .filter((member) => member.serverName !== '')
  const formatUnavailableList = (members) => members
    .map((member) => `${member.serverName}（${formatMcpUnavailableReason(member.reason)}）`)
    .join('、')

  const filteredGroups = q === ''
    ? state.groups
    : state.groups.filter((g) => {
        const unavailableText = formatUnavailableList(unavailableMembersOf(g))
        return matchText(`${g.alias} ${g.label} ${(g.servers || []).join(' ')} ${unavailableText}`, q)
      })

  const filteredServers = q === ''
    ? enabledServers
    : enabledServers.filter((s) => {
        const toolText = Array.isArray(s.tools)
          ? s.tools.map((t) => `${t?.toolName ?? ''} ${t?.publicName ?? ''} ${t?.description ?? ''}`).join(' ')
          : ''
        const stateLabel = formatMcpConnectionState(s.connectionState)
        return matchText(`${s.serverName} ${s.name ?? ''} ${formatMcpStatusText(s)} ${stateLabel} ${s.sessionInjectionIssue ?? ''} ${toolText}`, q)
      })
  const filteredDisabledServers = q === ''
    ? disabledServers
    : disabledServers.filter((s) => matchText(`${s.serverName} ${s.name ?? ''} 已停用 停用 disabled`, q))

  const activeServers = filteredServers.filter((s) => {
    if (s.injectionMode === 'always' || (Number(s.activeToolCount) || 0) > 0) return true
    const { availableTools } = classifyMcpServerTools(s)
    return availableTools.length > 0
  })

  const isSearching = q !== ''
  const groupByAlias = new Map(state.groups.map((g) => [String(g.alias).toLowerCase(), g]))
  const serverByName = new Map(enabledServers.map((s) => [String(s.serverName).toLowerCase(), s]))
  const recItems = isSearching
    ? []
    : (Array.isArray(recommended) ? recommended : [])
        .map((rec) => {
          const target = String(rec?.target ?? '').trim()
          if (!target) return null
          const key = target.toLowerCase()
          const matchedGroup = groupByAlias.get(key)
          if (matchedGroup) return { kind: 'group', group: matchedGroup, key: `rec-g-${matchedGroup.alias}` }
          const matchedServer = serverByName.get(key)
          if (matchedServer) return { kind: 'server', server: matchedServer, key: `rec-s-${matchedServer.serverName}` }
          return { kind: 'raw', target, subtitle: String(rec?.subtitle ?? ''), action: String(rec?.action ?? `/mcp ${target} `), key: `rec-r-${target}` }
        })
        .filter(Boolean)
        .slice(0, 5)
  const noMatches = filteredGroups.length === 0 && filteredServers.length === 0 && filteredDisabledServers.length === 0

  const renderGroupRow = (group, keyPrefix = 'group') => {
    const actionableServers = (Array.isArray(group?.servers) ? group.servers : [])
      .map((srv) => String(srv ?? '').trim())
      .filter(Boolean)
    const unavailableMembers = unavailableMembersOf(group)
    const unavailableText = formatUnavailableList(unavailableMembers)
    const actionable = actionableServers.length > 0
    const disabled = !actionable
    return (
      <button
        key={`${keyPrefix}-${group.alias}`}
        type="button"
        disabled={disabled}
        title={disabled ? '该组没有当前可用的服务，无法一键启用' : undefined}
        onClick={() => {
          if (disabled) return
          onInsert(`/mcp ${group.alias} `)
        }}
        onMouseEnter={(e) => {
          if (disabled) return
          e.currentTarget.style.background = 'var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.12))'
        }}
        onMouseLeave={(e) => {
          if (disabled) return
          e.currentTarget.style.background = 'transparent'
        }}
        data-dsh-mcp-group={group.alias}
        data-dsh-mcp-group-actionable={actionableServers.length}
        data-dsh-mcp-group-unavailable={unavailableMembers.length}
        style={{ ...rowButtonStyle, ...(disabled ? { opacity: 0.55, cursor: 'not-allowed' } : {}) }}
      >
        <span style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: '2px', flex: '1', minWidth: '0' }}>
          <span style={titleStyle}>{`${group.alias}${group.label ? ` · ${group.label}` : ''}`}</span>
          {actionableServers.length > 0 && (
            <span style={subtitleStyle}>{actionableServers.join(', ')}</span>
          )}
          {unavailableMembers.length > 0 && (
            <span
              style={{ ...subtitleStyle, color: 'var(--dsw-alias-label-warning, #e3b341)' }}
              data-dsh-mcp-group-unavailable-list={unavailableText}
            >
              {`不可用：${unavailableText}`}
            </span>
          )}
        </span>
        <span style={badgeStyle}>
          {unavailableMembers.length > 0
            ? `${actionableServers.length}台 · ${unavailableMembers.length}不可用`
            : `${actionableServers.length}台`}
        </span>
      </button>
    )
  }

  const renderServerRow = (server, keyPrefix) => {
    const isAlways = server.injectionMode === 'always'
    const isSessionActive = !isAlways && (Number(server.activeToolCount) || 0) > 0
    const statusText = formatMcpStatusText(server)
    const actionState = getMcpServerActionState(server, state.workspaceId)
    const busyServer = busyServerKey !== '' && busyServerKey === server.connectionKey
    const domainGroups = Array.isArray(server.domainGroups) ? server.domainGroups.filter(Boolean) : []
    const supportsToolAlways = state.supportsToolAlways || server.supportsToolAlways === true
    const { availableTools, enableableTools, unavailableTools } = classifyMcpServerTools(server)
    const connectionState = String(server.connectionState ?? '').trim()
    const stateLabel = connectionState ? formatMcpConnectionState(connectionState) : ''
    const connectionAlert = connectionState !== ''
      && !['healthy', 'connected', 'unknown'].includes(connectionState)
    const injectionIssue = String(server.sessionInjectionIssue ?? '').trim()
    const hasTools = availableTools.length > 0 || enableableTools.length > 0 || unavailableTools.length > 0
    const expandKey = `${keyPrefix}-${server.connectionKey || server.serverName}`
    const explicitExpand = expandedServers[expandKey]
    const matchesToolQuery = isSearching && hasTools && [...availableTools, ...enableableTools, ...unavailableTools].some((t) =>
      matchText(`${t.toolName} ${t.publicName} ${t.description}`, q),
    )
    const isExpanded = explicitExpand !== undefined
      ? explicitExpand
      : matchesToolQuery

    const filterToolList = (tools) => (
      !isSearching || matchText(`${server.serverName} ${server.name ?? ''}`, q)
        ? tools
        : tools.filter((t) => matchText(`${t.toolName} ${t.publicName} ${t.description}`, q))
    )
    const visibleAvailable = filterToolList(availableTools)
    const visibleEnableable = filterToolList(enableableTools)
    const visibleUnavailable = filterToolList(unavailableTools)

    return (
      <Fragment key={expandKey}>
        <div
          role="button"
          tabIndex={0}
          onClick={() => onInsert(`/mcp ${server.serverName} `)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              onInsert(`/mcp ${server.serverName} `)
            }
          }}
          onMouseEnter={(e) => {
            e.currentTarget.style.background = 'var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.12))'
          }}
          onMouseLeave={(e) => {
            e.currentTarget.style.background = 'transparent'
          }}
          data-dsh-mcp-server={server.serverName}
          data-dsh-mcp-connection-state={connectionState}
          data-dsh-mcp-injection-issue={injectionIssue}
          style={{ ...rowButtonStyle, flexDirection: 'column', alignItems: 'stretch', gap: '4px', boxSizing: 'border-box' }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', width: '100%' }}>
            <span style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: '2px', flex: '1', minWidth: '0' }}>
              <span style={titleStyle}>{server.serverName}</span>
              <span style={subtitleStyle}>
                {server.name && server.name !== server.serverName ? server.name : `${Number(server.totalToolCount) || 0} 个工具`}
              </span>
            </span>
            {hasTools && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  setExpandedServers((prev) => ({ ...prev, [expandKey]: !isExpanded }))
                }}
                style={dropChipStyle}
                title="展开或收起单工具列表"
              >
                {isExpanded ? '收起工具' : `工具 ${availableTools.length + enableableTools.length + unavailableTools.length}`}
              </button>
            )}
            <span
              style={{
                ...badgeStyle,
                ...(isAlways || isSessionActive || availableTools.length > 0
                  ? {
                      color: 'var(--dsw-alias-brand-primary, #4cc9f0)',
                      borderColor: 'var(--dsw-alias-border-l1, rgba(76,201,240,0.4))',
                    }
                  : {}),
              }}
            >
              {statusText}
            </span>
            {isSessionActive && (
              <button
                type="button"
                title={`撤销 ${server.serverName} 会话激活`}
                onClick={(e) => {
                  e.stopPropagation()
                  onInsert(`/mcp drop ${server.serverName}`)
                }}
                style={dropChipStyle}
              >
                撤销
              </button>
            )}
          </div>
          {(stateLabel !== '' || injectionIssue !== '') && (
            <div
              style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '4px' }}
            >
              {stateLabel !== '' && (
                <span
                  data-dsh-mcp-connection-state-badge={connectionState}
                  style={{
                    ...badgeStyle,
                    ...(connectionAlert
                      ? { color: 'var(--dsw-alias-label-warning, #e3b341)', borderColor: 'var(--dsw-alias-border-l1, rgba(227,179,65,0.45))' }
                      : {}),
                  }}
                  title={`连接状态：${stateLabel}`}
                >
                  {`连接：${stateLabel}`}
                </span>
              )}
              {injectionIssue !== '' && (
                <span
                  data-dsh-mcp-injection-issue-banner={injectionIssue}
                  style={{ ...subtitleStyle, color: 'var(--dsw-alias-label-warning, #e3b341)', whiteSpace: 'normal' }}
                >
                  {injectionIssue}
                </span>
              )}
            </div>
          )}
          <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '4px' }}>
            <span style={badgeStyle} title={`当前作用域：${actionState.scopeLabel}`}>
              {actionState.scopeLabel}
            </span>
            {domainGroups.map((dg) => (
              <span key={dg} style={badgeStyle}>{dg}</span>
            ))}
            <button
              type="button"
              disabled={busyServer}
              onClick={(e) => {
                e.stopPropagation()
                void handleToggleServerMode(server)
              }}
              style={dropChipStyle}
            >
              {busyServer ? '处理中…' : (isAlways ? '改为指令触发' : '设为自动注入')}
            </button>
            <button
              type="button"
              disabled={busyServer || actionState.bindProjectDisabled}
              title={actionState.bindProjectTitle}
              onClick={(e) => {
                e.stopPropagation()
                void handleSwitchServerScope(server, 'project')
              }}
              style={{
                ...dropChipStyle,
                ...(actionState.bindProjectDisabled ? { opacity: 0.45, cursor: 'not-allowed' } : {}),
              }}
            >
              绑定当前项目
            </button>
            <button
              type="button"
              disabled={busyServer || actionState.setGlobalDisabled}
              title={actionState.setGlobalDisabled ? '当前已是全局作用域' : '设为全局可见'}
              onClick={(e) => {
                e.stopPropagation()
                void handleSwitchServerScope(server, 'global')
              }}
              style={{
                ...dropChipStyle,
                ...(actionState.setGlobalDisabled ? { opacity: 0.45, cursor: 'not-allowed' } : {}),
              }}
            >
              设为全局
            </button>
          </div>
        </div>
        {hasTools && isExpanded && (
          <div style={toolGroupBoxStyle}>
            {visibleAvailable.length > 0 && (
              <>
                <div style={toolSubHeaderStyle}>{`可用（${visibleAvailable.length}）`}</div>
                {visibleAvailable.map((tool) => {
                  const toolKey = `${server.connectionKey || ''}::${tool.publicName}`
                  const busy = busyToolKey === toolKey
                  const showNextReq = recentlyGranted[toolKey] === true
                  const canToggleAlways = supportsToolAlways || typeof tool.alwaysOverride === 'boolean'
                  return (
                    <div
                      key={`avail-${tool.publicName}`}
                      style={toolRowStyle}
                      data-dsh-mcp-tool={tool.publicName}
                      data-dsh-mcp-tool-status={tool.status ?? ''}
                    >
                      <span style={{ display: 'flex', flexDirection: 'column', flex: '1', minWidth: '0' }}>
                        <span style={{ ...titleStyle, fontSize: '13px', lineHeight: '18px' }}>{tool.toolName}</span>
                        {tool.description !== '' && <span style={subtitleStyle}>{tool.description}</span>}
                      </span>
                      <span style={badgeStyle}>
                        {showNextReq ? `${formatMcpToolStatusLabel(tool.status)} · 下一次请求生效` : formatMcpToolStatusLabel(tool.status)}
                      </span>
                      {canToggleAlways && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={(e) => {
                            e.stopPropagation()
                            void handleToggleToolAlways(server, tool)
                          }}
                          style={tool.alwaysOverride === true ? actionChipPrimaryStyle : dropChipStyle}
                        >
                          {tool.alwaysOverride === true ? '取消自动注入' : '单工具自动注入'}
                        </button>
                      )}
                      {canRevokeMcpTool(tool.status) && (
                        <button
                          type="button"
                          disabled={busy}
                          data-dsh-mcp-action="revoke"
                          onClick={(e) => {
                            e.stopPropagation()
                            void handleRevokeTool(server, tool)
                          }}
                          style={dropChipStyle}
                        >
                          {busy ? '处理中…' : '移除'}
                        </button>
                      )}
                    </div>
                  )
                })}
              </>
            )}
            {visibleEnableable.length > 0 && (
              <>
                <div style={toolSubHeaderStyle}>{`可为本会话启用（${visibleEnableable.length}）`}</div>
                {visibleEnableable.map((tool) => {
                  const toolKey = `${server.connectionKey || ''}::${tool.publicName}`
                  const busy = busyToolKey === toolKey
                  const canToggleAlways = supportsToolAlways || typeof tool.alwaysOverride === 'boolean'
                  return (
                    <div
                      key={`enable-${tool.publicName}`}
                      style={toolRowStyle}
                      data-dsh-mcp-tool={tool.publicName}
                      data-dsh-mcp-tool-status={tool.status ?? ''}
                    >
                      <span style={{ display: 'flex', flexDirection: 'column', flex: '1', minWidth: '0' }}>
                        <span style={{ ...titleStyle, fontSize: '13px', lineHeight: '18px' }}>{tool.toolName}</span>
                        {tool.description !== '' && <span style={subtitleStyle}>{tool.description}</span>}
                      </span>
                      {canToggleAlways && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={(e) => {
                            e.stopPropagation()
                            void handleToggleToolAlways(server, tool)
                          }}
                          style={dropChipStyle}
                        >
                          {tool.alwaysOverride === true ? '取消自动注入' : '单工具自动注入'}
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={busy}
                        data-dsh-mcp-action="grant"
                        onClick={(e) => {
                          e.stopPropagation()
                          void handleGrantTool(server, tool)
                        }}
                        style={actionChipPrimaryStyle}
                      >
                        {busy ? '启用中…' : '在本会话使用'}
                      </button>
                    </div>
                  )
                })}
              </>
            )}
            {visibleUnavailable.length > 0 && (
              <>
                <div style={toolSubHeaderStyle}>{`仅缓存 · 未观测（${visibleUnavailable.length}）`}</div>
                {visibleUnavailable.map((tool) => (
                  <div
                    key={`unavailable-${tool.publicName}`}
                    style={toolRowStyle}
                    data-dsh-mcp-tool={tool.publicName}
                    data-dsh-mcp-tool-status={tool.status ?? ''}
                    data-dsh-mcp-tool-unavailable="true"
                  >
                    <span style={{ display: 'flex', flexDirection: 'column', flex: '1', minWidth: '0' }}>
                      <span style={{ ...titleStyle, fontSize: '13px', lineHeight: '18px' }}>{tool.toolName}</span>
                      {tool.description !== '' && <span style={subtitleStyle}>{tool.description}</span>}
                    </span>
                    <span style={badgeStyle}>{formatMcpToolStatusLabel(tool.status)}</span>
                  </div>
                ))}
              </>
            )}
          </div>
        )}
      </Fragment>
    )
  }

  return (
    <>
      <div
        data-dsh-mcp-state="ready"
        data-dsh-mcp-session={sid}
        data-dsh-mcp-groups={state.groups.length}
        data-dsh-mcp-servers={state.servers.length}
        data-dsh-mcp-disabled-servers={disabledServers.length}
        data-dsh-mcp-tools={state.servers.reduce((sum, server) => sum + (Array.isArray(server?.tools) ? server.tools.length : 0), 0)}
        style={listStyle}
      >
        {noMatches ? (
          <div style={statusMessageStyle}>没有匹配的 MCP 组或服务</div>
        ) : (
          <>
            {!isSearching && recItems.length > 0 && (
              <Fragment>
                <div style={sectionHeaderStyle}>
                  <span>本会话推荐</span>
                  <span style={{ opacity: 0.7 }}>{recItems.length}</span>
                </div>
                {recItems.map((item) => {
                  if (item.kind === 'group') return renderGroupRow(item.group, 'rec-group')
                  if (item.kind === 'server') return renderServerRow(item.server, 'rec')
                  return (
                    <button
                      key={item.key}
                      type="button"
                      onClick={() => onInsert(item.action.endsWith(' ') ? item.action : `${item.action} `)}
                      onMouseEnter={(e) => {
                        e.currentTarget.style.background = 'var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.12))'
                      }}
                      onMouseLeave={(e) => {
                        e.currentTarget.style.background = 'transparent'
                      }}
                      style={rowButtonStyle}
                    >
                      <span style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: '2px', flex: '1', minWidth: '0' }}>
                        <span style={titleStyle}>{item.target}</span>
                        <span style={subtitleStyle}>{item.subtitle || '点击插入 /mcp 指令'}</span>
                      </span>
                      <span style={badgeStyle}>推荐</span>
                    </button>
                  )
                })}
              </Fragment>
            )}

            {filteredGroups.length > 0 && (
              <Fragment>
                <div style={sectionHeaderStyle}>
                  <span>领域一键组</span>
                  <span style={{ opacity: 0.7 }}>{filteredGroups.length}</span>
                </div>
                {filteredGroups.map(renderGroupRow)}
              </Fragment>
            )}

            {!isSearching && activeServers.length > 0 && (
              <Fragment>
                <div style={sectionHeaderStyle}>
                  <span>当前会话已开 / 自动注入</span>
                  <span style={{ opacity: 0.7 }}>{activeServers.length}</span>
                </div>
                {activeServers.map((s) => renderServerRow(s, 'active'))}
              </Fragment>
            )}

            {filteredServers.length > 0 && (
              <Fragment>
                <div style={sectionHeaderStyle}>
                  <span>全部服务</span>
                  <span style={{ opacity: 0.7 }}>{filteredServers.length}</span>
                </div>
                {filteredServers.map((s) => renderServerRow(s, 'all'))}
              </Fragment>
            )}

            {filteredDisabledServers.length > 0 && (
              <Fragment>
                <div style={sectionHeaderStyle}>
                  <span>已停用（不可启用）</span>
                  <span style={{ opacity: 0.7 }}>{filteredDisabledServers.length}</span>
                </div>
                {filteredDisabledServers.map((s) => {
                  const displayName = String(s.name ?? '').trim()
                  return (
                    <div
                      key={`disabled-${s.serverName}`}
                      data-dsh-mcp-disabled-server={s.serverName}
                      title="已停用，不可在本会话启用"
                      style={{ ...rowButtonStyle, cursor: 'default' }}
                    >
                      <span style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: '2px', flex: '1', minWidth: '0' }}>
                        <span style={titleStyle}>{s.serverName}</span>
                        <span style={subtitleStyle}>
                          {displayName && displayName.toLowerCase() !== String(s.serverName).toLowerCase()
                            ? `${displayName} · 已停用 · 不可启用`
                            : '已停用 · 不可启用'}
                        </span>
                      </span>
                      <span style={badgeStyle}>已停用</span>
                    </div>
                  )
                })}
              </Fragment>
            )}
          </>
        )}
      </div>
      {notice !== undefined && (
        <div
          style={{
            ...noticeStyle,
            color: notice.kind === 'err' ? 'var(--dsw-alias-label-error, #ff7b72)' : noticeStyle.color,
          }}
        >
          {notice.text}
        </div>
      )}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '8px',
          margin: '0 12px 8px 16px',
          fontSize: '12px',
          lineHeight: '18px',
          color: 'var(--dsw-alias-label-tertiary, #8a94a6)',
        }}
      >
        <span>点单工具在本会话使用 · 或点击行插入 /mcp</span>
        {activeServers.some((s) => s.injectionMode !== 'always' && (Number(s.activeToolCount) || 0) > 0) && (
          <span
            role="button"
            tabIndex={-1}
            onClick={() => onInsert('/mcp drop ')}
            style={{
              flex: 'none',
              padding: '2px 8px',
              borderRadius: '999px',
              border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.35))',
              cursor: 'pointer',
              whiteSpace: 'nowrap',
            }}
          >
            清空激活
          </span>
        )}
      </div>
    </>
  )
}
