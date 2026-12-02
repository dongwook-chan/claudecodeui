import { useEffect, useRef, useState } from 'react';
import type { DragEvent } from 'react';

import type { SidebarProjectListProps } from '@/shared/types';
import { getPageTitle } from '@/shared/utils';
import SidebarProjectItem from '@/modules/sidebar/SidebarProjectItem';
import SidebarProjectsState from '@/modules/sidebar/SidebarProjectsState';


/** Rendered by SidebarContent to list the filtered projects, delegating each row to SidebarProjectItem. */
export default function SidebarProjectList({
  includeOffPagePins = true,
  projects,
  filteredProjects,
  selectedProject,
  selectedSession,
  isLoading,
  loadingProgress,
  isProjectExpanded,
  activeRename,
  initialSessionsLoaded,
  currentTime,

  deletingProjects,
  tasksEnabled,
  mcpServerStatus,
  getProjectSessions,
  onLoadMoreSessions,
  loadingMoreProjects,
  activeSessions,
  backgroundSessionIds,
  queuedSessionIds,
  attentionSessionIds,
  isProjectStarred,
  onRenameDraftChange,
  onToggleProject,
  onProjectSelect,
  onToggleStarProject,
  onStartEditingProject,
  onCancelEditingProject,
  onSaveProjectName,
  onDeleteProject,
  onSessionSelect,
  onArchiveSession,
  onDeleteSession,
  onForkSession,
  onMoveSession,
  onNewSession,
  onStartEditingSession,
  onCancelEditingSession,
  onSaveEditingSession,
  sessionSelection,
  onSetSessionSelection,
  onToggleSessionSelected,
  onCancelSessionSelection,
  onDeleteSelectedSessions,
  t,
}: SidebarProjectListProps) {
  const draggedSession = useRef<{ sessionId: string; projectId: string } | null>(null);
  const movePending = useRef(false);
  // Highlight the one eligible project header underneath the dragged row.
  const [dropProjectId, setDropProjectId] = useState<string | null>(null);

  const endDrag = () => {
    draggedSession.current = null;
    setDropProjectId(null);
  };
  const findDropProject = (event: DragEvent) => {
    const projectId = (event.target as HTMLElement).closest<HTMLElement>('[data-session-drop-project]')
      ?.dataset.sessionDropProject;
    return projectId && projectId !== draggedSession.current?.projectId && !deletingProjects.has(projectId)
      ? projectId
      : null;
  };

  const pageTitle = getPageTitle(selectedProject, selectedSession);
  const state = (
    <SidebarProjectsState
      isLoading={isLoading}
      loadingProgress={loadingProgress}
      projectsCount={projects.length}
      filteredProjectsCount={filteredProjects.length}
      t={t}
    />
  );

  useEffect(() => {
    document.title = pageTitle;
  }, [pageTitle]);

  const showProjects = !isLoading && projects.length > 0 && filteredProjects.length > 0;

  return (
      <div
        className="pb-safe-area-inset-bottom md:space-y-1"
        onDragStart={(event) => {
          const row = (event.target as HTMLElement).closest<HTMLElement>('[data-session-move-id]');
          const sessionId = row?.dataset.sessionMoveId;
          const projectId = row?.dataset.sessionMoveProject;
          if (!sessionId || !projectId) return;
          if (!onMoveSession || movePending.current) {
            event.preventDefault();
            return;
          }
          draggedSession.current = { sessionId, projectId };
          event.dataTransfer.effectAllowed = 'move';
          event.dataTransfer.setData('application/x-cloudcli-session', sessionId);
        }}
        onDragOver={(event) => {
          if (!draggedSession.current) return;
          const targetProjectId = findDropProject(event);
          setDropProjectId(targetProjectId);
          if (targetProjectId) {
            event.preventDefault();
            event.dataTransfer.dropEffect = 'move';
          }
        }}
        onDragLeave={(event) => {
          if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
            setDropProjectId(null);
          }
        }}
        onDragEnd={endDrag}
        onDrop={async (event) => {
          const source = draggedSession.current;
          const targetProjectId = findDropProject(event);
          endDrag();
          if (!source || !targetProjectId || !onMoveSession || movePending.current) return;
          event.preventDefault();
          movePending.current = true;
          try {
            await onMoveSession(source.sessionId, source.projectId, targetProjectId);
          } finally {
            movePending.current = false;
          }
        }}
      >
        {!showProjects
          ? state
          : filteredProjects.map((project) => {
              // Both renames are resolved here rather than inside the row, so
              // every other row is handed the same scalars on each keystroke and
              // its memo boundary holds.
              const renamingProject =
                activeRename?.target === 'project' && activeRename.id === project.projectId
                  ? activeRename
                  : null;
              const renamingSession =
                activeRename?.target === 'session' && activeRename.projectId === project.projectId
                  ? activeRename
                  : null;
              // Resolved here for the same reason as the renames: only the
              // project in selection mode sees a set, every other row keeps
              // being handed the same `null` and its memo holds.
              const selectedSessionIds =
                sessionSelection?.projectId === project.projectId ? sessionSelection.sessionIds : null;

              // React key + per-project state lookups all use the DB `projectId`
              // so they remain stable across renames and session changes.
              return (
              <SidebarProjectItem
                key={project.projectId}
                project={project}
                selectedProject={selectedProject}
                selectedSession={selectedSession}
                isExpanded={isProjectExpanded(project.projectId)}
                allowSessionDrag={Boolean(onMoveSession)}
                isSessionDropTarget={dropProjectId === project.projectId}
                isDeleting={deletingProjects.has(project.projectId)}
                isStarred={isProjectStarred(project.projectId)}
                isEditing={renamingProject !== null}
                renameDraft={renamingProject?.draft ?? ''}
                includeOffPagePins={includeOffPagePins}
                sessions={getProjectSessions(project)}
                initialSessionsLoaded={initialSessionsLoaded.has(project.projectId)}
                isLoadingMoreSessions={loadingMoreProjects.has(project.projectId)}
                currentTime={currentTime}
                sessionRenameId={renamingSession?.id ?? null}
                sessionRenameDraft={renamingSession?.draft ?? ''}
                tasksEnabled={tasksEnabled}
                mcpServerStatus={mcpServerStatus}
                onRenameDraftChange={onRenameDraftChange}
                onToggleProject={onToggleProject}
                onProjectSelect={onProjectSelect}
                onToggleStarProject={onToggleStarProject}
                onStartEditingProject={onStartEditingProject}
                onCancelEditingProject={onCancelEditingProject}
                onSaveProjectName={onSaveProjectName}
                onDeleteProject={onDeleteProject}
                onSessionSelect={onSessionSelect}
                onArchiveSession={onArchiveSession}
                onDeleteSession={onDeleteSession}
                onForkSession={onForkSession}
                onLoadMoreSessions={onLoadMoreSessions}
                activeSessions={activeSessions}
                backgroundSessionIds={backgroundSessionIds}
                queuedSessionIds={queuedSessionIds}
                attentionSessionIds={attentionSessionIds}
                onNewSession={onNewSession}
                onStartEditingSession={onStartEditingSession}
                onCancelEditingSession={onCancelEditingSession}
                onSaveEditingSession={onSaveEditingSession}
                selectedSessionIds={selectedSessionIds}
                onSetSessionSelection={onSetSessionSelection}
                onToggleSessionSelected={onToggleSessionSelected}
                onCancelSessionSelection={onCancelSessionSelection}
                onDeleteSelectedSessions={onDeleteSelectedSessions}
                t={t}
              />
            );
          })}
    </div>
  );
}
