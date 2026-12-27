export interface User {
  id: string; email: string; name: string; role: "admin" | "member" | "intern"; group_id: string; group_name: string; group_type: "clinical" | "bd" | "general" | "qa"; must_change_password: number; email_notifications: number; onboarding_done: number; approval_status: "pending" | "approved" | "rejected"; company_id?: string; company_name?: string; is_system_admin?: number;
}

export interface Project {
  id: string; name: string; description: string; group_id: string; group_name: string; group_type: "clinical" | "bd" | "general" | "qa"; owner_id: string; owner_name: string; visibility: "all" | "group" | "private"; status: "active" | "paused" | "done" | "archived"; progress: number; progress_mode: "manual" | "auto"; goal_summary: string; product: string; site: string; start_date: string | null; target_date: string | null; auto_archive: number; archived_at: string | null; last_activity_at: string; risk_level: "low" | "medium" | "high" | null; risk_summary: string | null; risk_suggestions: string | null; risk_updated_at: string | null;
  /** 狀態燈號：最近一則有標示的進度紀錄。 */
  health?: "on_track" | "at_risk" | "off_track" | null; health_at?: string | null;
  /** 主管摘要：一句結論與需要主管決定的事。 */
  headline?: string | null; headline_at?: string | null; decision_needed?: string | null; decision_at?: string | null;
  /** 最近一則有人寫的進度紀錄（不含系統自動寫的）。 */
  last_note_at?: string | null;
  /** 例行作業：沒有終點，主管版面平常收起來。 */
  routine?: number;
  /** 查登、展延類案子目前的階段。 */
  phase?: "preparing" | "submitted" | "reviewing" | "supplement" | "approved" | null; phase_at?: string | null;
  /** 自動進度有沒有東西可以算；0 代表還沒拆任務，百分比沒有意義。 */
  has_work?: number;
  /** 只有 /dashboard 會帶：最近一個未完成的里程碑。 */
  next_milestone?: { title: string; due_date: string } | null;
  /** 清單類端點才有；專案內頁另有 members。 */
  member_ids?: string[];
  /** 母專案；null 是一般（或母）專案。子專案只有一層。 */
  parent_id?: string | null;
}

export interface Metadata {
  groups: Array<{ id: string; name: string; type: string }>;
  templates: Array<{ id: string; name: string; group_id: string | null; stages_json: string }>;
  users: Array<{ id: string; name: string; email: string; role: string; group_id: string }>;
}

export interface Stage { id: string; project_id: string; name: string; color: string; position: number }
export interface Task { id: string; project_id: string; stage_id: string; title: string; description: string; assignee_id: string | null; assignee_name?: string; start_date: string | null; due_date: string | null; position: number; done: number; done_at: string | null; created_at: string; dependency_ids: string[]; comment_count: number; attachment_count: number; subtask_total?: number; subtask_done?: number; fields?: Record<string, string> }
export interface TaskField { id: string; name: string; type: "text" | "number" | "date" | "select"; options: string[]; position: number }
export interface Subtask { id: string; task_id: string; title: string; done: number; done_at: string | null; assignee_id: string | null; assignee_name?: string | null; due_date: string | null; position: number; created_at: string }
export interface Milestone { id: string; title: string; due_date: string | null; end_date: string | null; done: number; done_at?: string | null; position: number; kind: "milestone" | "event" }
export interface ProgressUpdate { id: string; author_id: string; content: string; progress_snapshot: number | null; author_name: string; is_support: number; created_at: string; edited_at: string | null; edited_by: string | null; can_edit: boolean; health?: "on_track" | "at_risk" | "off_track" | null }
export interface Enrollment { id: string; record_date: string; site: string | null; count: number; note: string; created_by_name: string }
export interface BdCase { id: string; case_name: string; product_name: string; case_type: string; submission_no: string | null; current_status: string; submitted_at: string | null; expected_approval: string | null; note: string }
export interface BdEvent { id: string; case_id: string; event_date: string; event_type: string; description: string; created_by_name: string }
export interface BdFee { id: string; case_id: string | null; fee_date: string; category: string; amount: number; currency: string; note: string }
export interface ProjectFile { id: string; project_id: string; task_id: string | null; filename: string; size: number; content_type: string; uploaded_by: string; uploaded_by_name: string; task_title: string | null; created_at: string; can_delete: boolean }
export interface TaskComment { id: string; task_id: string; author_id: string; author_name: string; content: string; created_at: string }
export interface AutomationRule { id: string; project_id: string; name: string; trigger_type: string; trigger_param: string | null; action_type: string; action_param_user: string | null; action_param_text: string | null; action_param_agent?: string | null; enabled: number }
export interface License { id: string; project_id: string; name: string; subject: string; authority: string; license_no: string | null; issued_at: string | null; expires_at: string; status: "有效" | "換證中" | "已過期" | "已停用"; note: string; created_by_name: string }
export type CcrStatus = "申請" | "評估中" | "已核准" | "執行中" | "效期確認" | "已結案" | "駁回";
export interface CcrRecord { id: string; project_id: string; ccr_no: string; title: string; target_type: string; description: string; reason: string; classification: "重大" | "次要"; impact_assessment: string | null; status: CcrStatus; requested_by: string; requested_by_name: string; approved_by_name: string | null; requested_at: string; approved_at: string | null; closed_at: string | null; note: string }
export interface CcrEvent { id: string; ccr_id: string; event_type: string; from_status: string | null; to_status: string | null; description: string; created_by_name: string; created_at: string }
export interface KeyResult { id: string; project_id: string; title: string; owner_id: string | null; owner_name: string | null; quarter: string; status: "未開始" | "進行中" | "完成" | "暫停"; note: string; position: number }
export interface RegEntryFile { entry_id: string; id: string; filename: string; size: number; content_type: string; position: number }
export interface RegEntry { id: string; entry_date: string; entry_type: "announcement" | "meeting"; product_line: string; category: string | null; title: string; key_points: string | null; link: string | null; file_id: string | null; files: RegEntryFile[]; created_by_name: string; created_at: string; status: "published" | "draft"; source: "manual" | "tfda_rss"; source_ref: string | null;
  /** 主管摘要；brief_confirmed=0 是 AI 草稿，只有維護者拿得到內容。 */
  brief_title?: string | null; impact_level?: "action" | "watch" | "info" | null; brief_impact?: string | null; brief_action?: string | null; brief_confirmed?: number; brief_drafted_at?: string | null;
  /** 摘要確認之後原文又改過，等維護者重新確認。 */
  brief_stale_at?: string | null;
  projects?: Array<{ id: string; name: string }> }

export interface ProjectDetail {
  project: Project; permissions: { can_edit: boolean; can_manage: boolean; can_view_fees: boolean };
  /** 子專案才有：看得到時帶母專案的 id 與名稱。 */
  parent?: { id: string; name: string } | null;
  /** 母專案（或還沒有子專案的一般專案）才有：看得到的子專案與任務完成狀況。 */
  children?: ChildProject[];
  members: Array<{ id: string; name: string; email: string; role: string; group_name: string }>;
  stages: Stage[]; tasks: Task[]; milestones: Milestone[];
  /** 任務自訂欄位（這個專案自己定義的）。 */
  task_fields?: TaskField[];
  // 以下集合只在對應分頁開啟時才載入；undefined 代表「尚未載入」，與「載入後為空」不同。
  progress_updates?: ProgressUpdate[];
  clinical_settings?: { project_id: string; target_n: number } | null; enrollments?: Enrollment[];
  bd_cases?: BdCase[]; bd_events?: BdEvent[]; bd_fees?: BdFee[];
}

export interface ChildProject {
  id: string; name: string; status: Project["status"]; progress: number; progress_mode?: string; has_work?: number; owner_id: string; owner_name: string;
  start_date: string | null; target_date: string | null; task_total: number; task_done: number; task_overdue: number;
}
