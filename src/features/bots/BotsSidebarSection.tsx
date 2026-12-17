// 侧栏里的 Bots 分组：每个 Bot 一行，像联系人——头像随状态动、名字，需要你时加琥珀点。
// 点一下打开它的长期会话（Bot 就是这个会话加上设定），正在看它的会话或设置页时这一行亮起。
// 只在 Runtime 支持 Bots 时出现。点“+”新建 Bot 或群聊。Bot 多时只显示最要紧的 3 个（需要你 → 在说话 → 其余），
// 其余点“显示全部”就地展开（sidebarBots）。Bot 下面列群聊：叠头像 + 群名 + 在做的件数，有事等你时加琥珀点。
import './bots-messages'
import { useCallback, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { roomPath, sessionIdFromPath } from '@/app/routes'
import { Bot as BotIcon, Plus, Users } from 'lucide-react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useI18n } from '@/app/use-i18n'
import { useRuntimeCapabilitiesStore } from '@/stores/runtime-capabilities-store'
import { runtimeFeatureAvailable } from '@/types/runtime-capabilities'
import { cn } from '@/lib/utils'
import { BotAvatar } from './BotAvatar'
import { botActivityLine, botAvatarState, SIDEBAR_BOT_LIMIT, sidebarBots } from './bot-presentation'
import { useBotsPolling, useBotsStore } from './bots-store'
import { NewBotDialog } from './NewBotDialog'
import { NewRoomDialog } from './NewRoomDialog'
import { RoomAvatarStack } from './RoomAvatarStack'
import { useRoomsPolling, useRoomsStore } from './rooms-store'
import { useOpenBot } from './use-open-bot'

export function BotsSidebarSection() {
  const { t } = useI18n()
  const enabled = useRuntimeCapabilitiesStore((state) =>
    runtimeFeatureAvailable(state.capabilities, 'bots'),
  )
  const bots = useBotsStore((state) => state.bots)
  const navigate = useNavigate()
  const location = useLocation()
  const [creating, setCreating] = useState(false)
  const [creatingRoom, setCreatingRoom] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const rooms = useRoomsStore((state) => state.rooms)
  // 侧栏没有提示条：会话打不开时退到这个 Bot 的设置页，在那里“和它聊天”重试并看到原因。
  const openBot = useOpenBot(
    useCallback(
      (_message: string, botId: string) => navigate(`/bots/${encodeURIComponent(botId)}`),
      [navigate],
    ),
  )
  useBotsPolling(enabled)
  useRoomsPolling(enabled)
  if (!enabled) return null
  const sessionId = sessionIdFromPath(location.pathname)
  const current =
    /^\/bots\/([^/]+)/.exec(location.pathname)?.[1] ??
    bots.find((bot) => sessionId && bot.threadSessionId === sessionId)?.id
  const { shown, hidden } = sidebarBots(bots, { expanded, currentId: current })
  return (
    <section data-sidebar-bots aria-label={t('bots:sidebar.title')} className="mb-2">
      <div className="flex h-[26px] items-center gap-1.5 px-2.5 text-xs font-medium text-content-muted">
        <h2 className="flex-1">{t('bots:sidebar.title')}</h2>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              data-sidebar-bots-new
              className="grid size-6 place-items-center rounded-md hover:bg-surface-hover hover:text-content"
              aria-label={t('bots:sidebar.new')}
              title={t('bots:sidebar.new')}
            >
              <Plus className="size-3.5" aria-hidden="true" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={() => setCreating(true)}>
              <BotIcon aria-hidden="true" />
              {t('bots:sidebar.newBot')}
            </DropdownMenuItem>
            <DropdownMenuItem disabled={!bots.length} onSelect={() => setCreatingRoom(true)}>
              <Users aria-hidden="true" />
              {t('bots:sidebar.newRoom')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <ul role="list" className="m-0 list-none p-0">
        {shown.map((bot) => {
          const activity = bot.activity
          const line = botActivityLine(t, bot)
          return (
            <li key={bot.id}>
              <button
                type="button"
                data-sidebar-bot={bot.id}
                aria-current={current === bot.id ? 'page' : undefined}
                // 一行：头像（随状态动）+ 名字；最近一句放进悬停提示与读屏，需要你时名字后加琥珀点。
                title={line}
                className={cn(
                  'flex h-8 w-full min-w-0 items-center gap-2.5 rounded-[var(--r-md)] px-2.5 text-left hover:bg-surface-hover pointer-coarse:h-11',
                  current === bot.id && 'bg-surface-active hover:bg-surface-active',
                )}
                onClick={() => void openBot(bot)}
              >
                <BotAvatar avatar={bot.avatar} state={botAvatarState(bot)} size={20} />
                <span className="min-w-0 flex-1 truncate text-[13.5px] text-content">
                  {bot.name}
                  <span className="sr-only">{` · ${line}`}</span>
                </span>
                {/* 在做几件：名字后一个安静的数字（悬停提示里写着在做哪件）。 */}
                {activity?.working ? (
                  <span
                    aria-hidden="true"
                    data-sidebar-bot-working={activity.working}
                    className="flex-none text-[11.5px] text-content-muted tabular-nums"
                  >
                    {activity.working}
                  </span>
                ) : null}
                {activity?.needsYou && (
                  <span aria-hidden="true" className="size-1.5 flex-none rounded-full bg-st-attn" />
                )}
              </button>
            </li>
          )
        })}
      </ul>
      {(hidden > 0 || (expanded && bots.length > SIDEBAR_BOT_LIMIT)) && (
        <button
          type="button"
          data-sidebar-bots-more
          aria-expanded={expanded}
          className="flex h-7 w-full items-center rounded-[var(--r-md)] px-2.5 pl-9 text-left text-xs text-content-muted transition-colors duration-(--d-fast) hover:bg-surface-hover hover:text-content-secondary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus pointer-coarse:h-11"
          onClick={() => setExpanded(!expanded)}
        >
          {expanded
            ? t('bots:sidebar.showLess')
            : t('bots:sidebar.showAll', { count: bots.length })}
        </button>
      )}
      {rooms.length > 0 && (
        <ul role="list" aria-label={t('bots:sidebar.rooms')} className="m-0 mt-0.5 list-none p-0">
          {rooms.map((room) => {
            const active = location.pathname === roomPath(room.id)
            const avatars = room.members
              .map((id) => bots.find((bot) => bot.id === id)?.avatar)
              .filter((avatar) => avatar !== undefined)
            return (
              <li key={room.id}>
                <button
                  type="button"
                  data-sidebar-room={room.id}
                  aria-current={active ? 'page' : undefined}
                  className={cn(
                    'flex h-8 w-full min-w-0 items-center gap-2.5 rounded-[var(--r-md)] px-2.5 text-left hover:bg-surface-hover pointer-coarse:h-11',
                    active && 'bg-surface-active hover:bg-surface-active',
                  )}
                  onClick={() => navigate(roomPath(room.id))}
                >
                  <RoomAvatarStack avatars={avatars} variant="tile" />
                  <span className="min-w-0 flex-1 truncate text-[13.5px] text-content">
                    {room.name}
                    {room.activity.needsYou && (
                      <span className="sr-only">{` · ${t('bots:room.needsYou')}`}</span>
                    )}
                  </span>
                  {room.activity.working > 0 && (
                    <span
                      aria-hidden="true"
                      className="flex-none text-[11.5px] text-content-muted tabular-nums"
                    >
                      {room.activity.working}
                    </span>
                  )}
                  {room.activity.needsYou && (
                    <span
                      aria-hidden="true"
                      className="size-1.5 flex-none rounded-full bg-st-attn"
                    />
                  )}
                </button>
              </li>
            )
          })}
        </ul>
      )}
      <NewRoomDialog
        open={creatingRoom}
        onOpenChange={setCreatingRoom}
        onCreated={(room) => navigate(roomPath(room.id))}
      />
      <NewBotDialog
        open={creating}
        onOpenChange={setCreating}
        onCreated={(bot) => void openBot(bot)}
      />
    </section>
  )
}
