import type { TaskPriority } from '@/shared/task-status.js';
import type { TaskRow, TaskStatus } from '@/shared/types.js';

export type ReefTodoStatus = '待办' | '进行中' | '阻塞' | '已完成' | '已取消';
export type ReefTodoPriority = '高' | '中' | '低';

export type ReefTodo = {
  id: string;
  title: string;
  status: ReefTodoStatus;
  priority: ReefTodoPriority;
  due: string;
  tags: string;
  created: string;
  updated: string;
  detail: string;
  history: string[];
};

export type MappedTodo = {
  title: string;
  status: ReefTodoStatus;
  priority: ReefTodoPriority;
  due: string;
  tags: string;
  detail: string;
};

export function oneLine(text: unknown): string {
  return String(text ?? '').replace(/\r/g, ' ').replace(/\n/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * archived counts as completed, not cancelled (user decision 2026-12-23):
 * archiving in Lovdex is the end of a finished task, and REEF has no
 * "archived" status.
 */
export function mapTaskStatus(task: Pick<TaskRow, 'status' | 'sub_status'>): ReefTodoStatus {
  switch (task.status as TaskStatus) {
    case 'todo':
      return '待办';
    case 'in_progress':
      return task.sub_status === 'blocked' || task.sub_status === 'failed' ? '阻塞' : '进行中';
    case 'in_review':
      return '进行中';
    case 'done':
    case 'archived':
      return '已完成';
    default:
      return '待办';
  }
}

export function mapTaskPriority(priority: TaskPriority | string): ReefTodoPriority {
  switch (priority) {
    case 'P0':
    case 'P1':
      return '高';
    case 'P3':
      return '低';
    default:
      return '中';
  }
}

export function mapTaskToTodo(task: TaskRow, projectName: string): MappedTodo {
  const title = oneLine(task.title) || '（无标题）';
  const prefix = oneLine(projectName);
  const parts: string[] = [];
  if (task.description && oneLine(task.description)) parts.push(oneLine(task.description));
  if (task.remark && oneLine(task.remark)) parts.push(`备注：${oneLine(task.remark)}`);
  if (task.project_path) parts.push(`项目：${task.project_path}`);
  if (task.deadline) parts.push(`截止：${task.deadline}`);
  if (task.session_id) parts.push(`会话：${task.session_id}`);
  if (task.ai_summary && oneLine(task.ai_summary)) parts.push(`AI 摘要：${oneLine(task.ai_summary)}`);
  const baseTags = oneLine(task.label);
  const tags = task.status === 'archived' ? (baseTags ? `${baseTags} 归档` : '归档') : baseTags;
  return {
    title: prefix ? `${prefix} · ${title}` : title,
    status: mapTaskStatus(task),
    priority: mapTaskPriority(task.priority),
    due: oneLine(task.deadline),
    tags,
    detail: parts.join('；'),
  };
}
