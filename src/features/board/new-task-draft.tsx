// 新任务草稿（'/board/new'）的看板一侧：项目、派发偏好（模型、思考档位、审批与运行模式）。
// 会话页把草稿画成会话页的样子（同一个输入框），这里只提供契约 NewTaskDraftChrome：项目芯片、
// 第一条消息前的建会话（prepareLaunchSession）。派发浮层与主页草稿退役后，新任务只有这一个入口。
// 偏好照旧记在 pisper-launch-defaults：侧栏“在此项目新建任务”先写项目再打开草稿，草稿就落在那个项目。
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { ChevronDown, Folder, FolderOpen, FolderPlus, Laptop, Plus, Server } from 'lucide-react'
import { useI18n } from '@/app/use-i18n'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import {
  COMPOSER_CHIP_CLASSES,
  type NewTaskDraftChrome,
  type NewTaskProjectVariant,
} from '@/features/chat/public-launch'
import { useMachines, type Machine } from '@/features/machines/public'
import { workspaceName } from '@/lib/format'
import { cn } from '@/lib/utils'
import { useRuntimeCapabilitiesStore } from '@/stores/runtime-capabilities-store'
import { prepareLaunchSession } from './board-launch'
import { projectDisambiguation } from './card-presentation'
import { ProjectPickerDialogs } from './ProjectPickerDialogs'
import {
  LAUNCH_SAFE_EXECUTION_MODES,
  useLaunchDefaultsStore,
  type LaunchExecutionMode,
  type LaunchRunMode,
} from './launch-defaults-store'
import { useLaunchOptions } from './useLaunchOptions'
import { useNewProjectPicker } from './useNewProjectPicker'

const MachineFolderDialog = lazy(() =>
  import('@/features/machines/public-folder-dialog').then((module) => ({
    default: module.MachineFolderDialog,
  })),
)

// 草稿里“不选项目”的取值：Runtime 为新会话建空文件夹。
const NO_PROJECT_VALUE = '\u0000no-project'

function isExecutionMode(mode: string): mode is LaunchExecutionMode {
  return mode === 'full-access' || (LAUNCH_SAFE_EXECUTION_MODES as readonly string[]).includes(mode)
}

function isRunMode(mode: string): mode is LaunchRunMode {
  return mode === 'plan' || mode === 'goal' || mode === 'team'
}

export function useNewTaskDraftChrome({
  active,
  onError,
}: {
  active: boolean
  // 选目录失败等提示：交给宿主的全局提示。
  onError: (message: string) => void
}): NewTaskDraftChrome {
  const { t, language } = useI18n()
  const navigate = useNavigate()
  const options = useLaunchOptions()
  const remoteMachines = useMachines()
  const [folderMachine, setFolderMachine] = useState<Machine | null>(null)
  const defaults = useLaunchDefaultsStore()
  // 本次草稿临时选了“完全访问”：不写进偏好，第一条消息发出后回到记住的安全模式。
  const [fullAccess, setFullAccess] = useState(false)
  // 项目菜单的“选择文件夹 / 新建文件夹”：等菜单关闭、焦点归还阶段再打开对话框，否则焦点会被菜单拉回芯片。
  const afterMenuClose = useRef<(() => void) | null>(null)
  const projectPicker = useNewProjectPicker({ onProjectChosen: () => undefined, onError })
  // 旧 Runtime 没有新建文件夹接口：菜单里只留“选择文件夹…”。
  const canCreateFolder = useRuntimeCapabilitiesStore(
    (state) => state.capabilities.features.workspaceFolders,
  )

  const [selectedModel, setSelectedModel] = useState('')
  useEffect(() => {
    if (!active) setSelectedModel('')
  }, [active])
  const model = options.models.some((item) => item.key === selectedModel)
    ? selectedModel
    : options.defaultModel
  const thinkingLevels = options.models.find((item) => item.key === model)?.thinkingLevels ?? []
  const thinkingLevel = thinkingLevels.includes(defaults.thinkingLevel)
    ? defaults.thinkingLevel
    : ''
  // 没选档位时按 Runtime 默认档位显示（只显示，不写入会话），让人知道这次用哪一档。
  const shownThinking =
    thinkingLevel ||
    (thinkingLevels.includes(options.defaultThinkingLevel) ? options.defaultThinkingLevel : '')
  const executionMode: LaunchExecutionMode = fullAccess
    ? 'full-access'
    : defaults.executionMode || 'approval-required'
  const runMode: LaunchRunMode =
    (defaults.runMode === 'team' && !options.teamAvailable) ||
    (defaults.runMode === 'goal' && !options.goalsAvailable)
      ? 'plan'
      : defaults.runMode
  const projects = useMemo(() => {
    if (!defaults.cwd || options.projects.some((project) => project.cwd === defaults.cwd))
      return options.projects
    const label =
      defaults.cwd
        .replace(/[\\/]+$/, '')
        .split(/[\\/]/)
        .pop() || defaults.cwd
    return [{ key: defaults.cwd, cwd: defaults.cwd, label }, ...options.projects]
  }, [defaults.cwd, options.projects])
  const projectHints = useMemo(() => projectDisambiguation(projects), [projects])
  // 没有记住的目录时沿用最近有会话的项目；不选项目时不带目录，记住的项目留着，切回时不用重选。
  const projectless = defaults.projectless
  // 列表还没回来时也按记住的机器走：不能在这个空档把任务悄悄发到本机。
  const onMachine = Boolean(defaults.machineId)
  const machine = remoteMachines.machines.find((item) => item.id === defaults.machineId)
  const { rememberLaunch } = defaults
  // 机器被移除了：回到本机项目，芯片上看得见，不留一个发不出去的选择。
  useEffect(() => {
    if (onMachine && remoteMachines.loaded && !machine)
      rememberLaunch({ machineId: '', machineCwd: '' })
  }, [machine, onMachine, remoteMachines.loaded, rememberLaunch])
  const cwd =
    onMachine || projectless ? '' : defaults.cwd || options.defaultCwd || projects[0]?.cwd || ''
  const project = onMachine || projectless ? undefined : projects.find((item) => item.cwd === cwd)
  const machineLabel = `${machine?.name ?? ''}:${workspaceName(defaults.machineCwd, language)}`
  const projectLabel = onMachine
    ? machineLabel
    : project?.label ||
      (projectless ? t('board:launch.noProject') : t('board:launch.defaultProject'))
  const projectAria = t('board:launch.projectLabel', {
    project: project
      ? projectHints.get(project.key)
        ? `${project.label} (${projectHints.get(project.key)})`
        : project.label
      : projectLabel,
  })

  // 桌面在输入框工具行里画成芯片；手机照参考稿不占工具行，放在顶栏“新任务”下面一行，
  // 和会话页顶栏写项目名的位置一致。
  const renderProjectControl = (variant: NewTaskProjectVariant) => (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          {/* 派发目标仓库最不能看错：悬停给完整路径；目录名是机器路径，用等宽。 */}
          <button
            type="button"
            className={
              variant === 'header'
                ? // 只有 24 高的一行字：伪元素把触控区撑到 44（规格 v2 第 7 节）。
                  'relative inline-flex h-6 max-w-full min-w-0 cursor-pointer items-center gap-1 rounded-full px-2 text-xs leading-4 text-content-muted outline-none after:absolute after:-inset-x-1 after:-inset-y-2.5 after:content-[""] focus-visible:outline-2 focus-visible:outline-focus active:bg-surface-hover aria-expanded:bg-surface-hover'
                : cn(COMPOSER_CHIP_CLASSES, 'max-w-[24ch] max-[650px]:max-w-[14ch]')
            }
            title={
              onMachine
                ? `${machine?.name ?? ''}:${defaults.machineCwd}`
                : project?.cwd || undefined
            }
            aria-label={projectAria}
            data-new-task-project={
              onMachine ? `machine:${defaults.machineId}` : projectless ? 'none' : cwd || 'default'
            }
          >
            {onMachine ? (
              <Server
                size={variant === 'header' ? 12 : 14}
                className="shrink-0"
                aria-hidden="true"
              />
            ) : (
              <Folder
                size={variant === 'header' ? 12 : 14}
                className="shrink-0"
                aria-hidden="true"
              />
            )}
            <span className={cn('min-w-0 truncate', (project?.label || onMachine) && 'font-mono')}>
              {projectLabel}
            </span>
            <ChevronDown
              size={variant === 'header' ? 12 : 14}
              className={cn('shrink-0 opacity-70', variant === 'chip' && 'max-[650px]:hidden')}
              aria-hidden="true"
            />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align={variant === 'header' ? 'center' : 'start'}
          side={variant === 'header' ? 'bottom' : 'top'}
          // 登记的空项目会让列表变长：最多用到视口可用高度，不在 320px 处把末项截半。
          className="max-h-[min(24rem,var(--radix-dropdown-menu-content-available-height))] w-64 overflow-y-auto"
          onCloseAutoFocus={(event) => {
            const next = afterMenuClose.current
            if (!next) return
            afterMenuClose.current = null
            event.preventDefault()
            next()
          }}
        >
          <DropdownMenuRadioGroup
            value={onMachine ? '' : projectless ? NO_PROJECT_VALUE : cwd}
            onValueChange={(next) =>
              defaults.rememberLaunch(
                next === NO_PROJECT_VALUE ? { projectless: true } : { cwd: next },
              )
            }
          >
            <DropdownMenuRadioItem value={NO_PROJECT_VALUE}>
              <span className="min-w-0 truncate">{t('board:launch.noProject')}</span>
            </DropdownMenuRadioItem>
            <DropdownMenuSeparator />
            <DropdownMenuLabel>{t('board:launch.projects')}</DropdownMenuLabel>
            {/* 空目录表示“沿用最近项目”，只有一个项目都没有时才真正落到 Runtime 默认目录。 */}
            {projects.length === 0 && (
              <DropdownMenuRadioItem value="">
                {t('board:launch.defaultProject')}
              </DropdownMenuRadioItem>
            )}
            {projects.map((item) => (
              <DropdownMenuRadioItem key={item.key} value={item.cwd} title={item.cwd}>
                <span className="min-w-0 truncate font-mono text-xs">{item.label}</span>
                {projectHints.get(item.key) && (
                  <span className="ml-auto min-w-0 truncate pl-2 font-mono text-xs text-content-muted">
                    {projectHints.get(item.key)}
                  </span>
                )}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
          <DropdownMenuSeparator />
          {/* 列表里没有想要的目录时就地新建项目：选一个已有文件夹，或者新建一个空文件夹。 */}
          <DropdownMenuItem
            disabled={projectPicker.picking}
            data-launch-new-project
            onSelect={() => (afterMenuClose.current = () => void projectPicker.newProject())}
          >
            <FolderOpen aria-hidden="true" />
            {t('board:launch.chooseFolder')}
          </DropdownMenuItem>
          {canCreateFolder && (
            <DropdownMenuItem
              data-launch-new-folder
              onSelect={() =>
                (afterMenuClose.current = () => projectPicker.newFolder(cwd || options.defaultCwd))
              }
            >
              <FolderPlus aria-hidden="true" />
              {t('board:launch.newFolder')}
            </DropdownMenuItem>
          )}
          {remoteMachines.available && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuLabel>{t('board:launch.machines')}</DropdownMenuLabel>
              {remoteMachines.machines.map((item) => (
                <DropdownMenuItem
                  key={item.id}
                  data-launch-machine={item.id}
                  onSelect={() => (afterMenuClose.current = () => setFolderMachine(item))}
                >
                  {item.kind === 'ssh' ? (
                    <Server aria-hidden="true" />
                  ) : (
                    <Laptop aria-hidden="true" />
                  )}
                  <span className="min-w-0 truncate">{item.name}</span>
                  <span
                    aria-hidden="true"
                    className={cn(
                      'ml-auto size-2 flex-none rounded-full',
                      item.online ? 'bg-success' : 'bg-content-faint',
                    )}
                  />
                </DropdownMenuItem>
              ))}
              <DropdownMenuItem
                data-launch-add-machine
                onSelect={() => navigate('/config/remote-access')}
              >
                <Plus aria-hidden="true" />
                {t('board:launch.addMachine')}
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <ProjectPickerDialogs
        picker={projectPicker.picker}
        folderDialog={projectPicker.folderDialog}
      />
      {folderMachine && (
        <Suspense fallback={null}>
          <MachineFolderDialog
            machine={folderMachine}
            initialCwd={
              folderMachine?.id === defaults.machineId
                ? defaults.machineCwd
                : (folderMachine?.defaultCwd ?? '')
            }
            onOpenChange={(open) => {
              if (!open) setFolderMachine(null)
            }}
            onChosen={(chosen, resolved) => {
              rememberLaunch({ machineId: chosen.id, machineCwd: resolved })
              setFolderMachine(null)
            }}
          />
        </Suspense>
      )}
    </>
  )

  return {
    cwd,
    model,
    availableModels: options.models,
    thinkingLevel: shownThinking,
    availableThinkingLevels: thinkingLevels,
    executionMode,
    runMode,
    onModelChange: (key) => {
      setSelectedModel(key)
      defaults.rememberLaunch({ thinkingLevel: '' })
    },
    onThinkingLevelChange: (level) => defaults.rememberLaunch({ thinkingLevel: level }),
    onExecutionModeChange: (mode) => {
      if (!isExecutionMode(mode)) return false
      setFullAccess(mode === 'full-access')
      // 安全模式照常记住；完全访问只留在本次草稿里。
      if (mode !== 'full-access') defaults.rememberLaunch({ executionMode: mode })
      return true
    },
    onRunModeChange: (mode) => {
      if (!isRunMode(mode)) return false
      defaults.rememberLaunch({ runMode: mode })
      return true
    },
    renderProjectControl,
    prepare: (prompt) =>
      prepareLaunchSession({
        prompt,
        cwd,
        projectless,
        machine: onMachine ? { id: defaults.machineId, cwd: defaults.machineCwd } : null,
        model,
        thinkingLevel,
        executionMode,
        runMode,
      }),
    onSent: () => {
      setFullAccess(false)
    },
  }
}
