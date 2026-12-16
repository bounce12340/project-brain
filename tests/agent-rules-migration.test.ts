import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { applyMigration } from "./helpers/d1-sqlite";

/** migration 0038 重建 automation_rules（加上 call_agent 與 action_param_agent）：既有規則必須原樣保留。 */
describe("migration 0038：automation_rules 重建", () => {
  it("既有規則保留；之後可以存 call_agent；agent 刪除後規則的 agent 欄位清空", () => {
    const raw = new DatabaseSync(":memory:");
    raw.exec("PRAGMA foreign_keys = ON");
    const dir = new URL("../migrations/", import.meta.url);
    const files = readdirSync(dir).filter((name) => name.endsWith(".sql")).sort();
    for (const file of files.filter((name) => name < "0038")) applyMigration(raw, file, readFileSync(new URL(file, dir), "utf8"));
    raw.exec(`INSERT INTO projects (id,name,description,group_id,owner_id,visibility,status,progress) VALUES ('p1','P','','grp_general','usr_admin','group','active',0);
      INSERT INTO automation_rules (id,project_id,name,trigger_type,trigger_param,action_type,action_param_user,action_param_text,enabled,created_by) VALUES
        ('r1','p1','完成通知','task_done',NULL,'notify_user','usr_admin','完成了',1,'usr_admin'),
        ('r2','p1','進度紀錄','progress_reached','50','log_update',NULL,NULL,0,'usr_admin');`);
    expect(() => raw.exec("INSERT INTO automation_rules (id,project_id,name,trigger_type,action_type) VALUES ('x','p1','x','task_done','call_agent')")).toThrow();
    for (const file of files.filter((name) => name >= "0038")) applyMigration(raw, file, readFileSync(new URL(file, dir), "utf8"));
    expect(raw.prepare("SELECT id,name,trigger_type,trigger_param,action_type,action_param_user,action_param_text,enabled,created_by,action_param_agent FROM automation_rules ORDER BY id").all()).toEqual([
      { id: "r1", name: "完成通知", trigger_type: "task_done", trigger_param: null, action_type: "notify_user", action_param_user: "usr_admin", action_param_text: "完成了", enabled: 1, created_by: "usr_admin", action_param_agent: null },
      { id: "r2", name: "進度紀錄", trigger_type: "progress_reached", trigger_param: "50", action_type: "log_update", action_param_user: null, action_param_text: null, enabled: 0, created_by: "usr_admin", action_param_agent: null },
    ]);
    raw.exec(`INSERT INTO agent_connections (id,company_id,name,endpoint_url,signing_secret_ciphertext,created_by) VALUES ('a1','co_uic','agent','https://x.example/h','v1:x','usr_admin');
      INSERT INTO automation_rules (id,project_id,name,trigger_type,action_type,action_param_agent,created_by) VALUES ('r3','p1','派工','task_done','call_agent','a1','usr_admin');
      DELETE FROM agent_connections WHERE id='a1';`);
    expect(raw.prepare("SELECT action_param_agent FROM automation_rules WHERE id='r3'").get()).toEqual({ action_param_agent: null });
    // 刪除專案時規則照舊一起刪
    raw.exec("DELETE FROM projects WHERE id='p1'");
    expect(raw.prepare("SELECT COUNT(*) AS n FROM automation_rules").get()).toEqual({ n: 0 });
    expect(raw.prepare("SELECT name FROM sqlite_master WHERE name LIKE '%backup%'").all()).toEqual([]);
  });
});

describe("migration 0039：取件模式", () => {
  it("既有 agent 預設為 webhook，參照它的排程與規則不受影響", () => {
    const raw = new DatabaseSync(":memory:");
    raw.exec("PRAGMA foreign_keys = ON");
    const dir = new URL("../migrations/", import.meta.url);
    const files = readdirSync(dir).filter((name) => name.endsWith(".sql")).sort();
    for (const file of files.filter((name) => name < "0039")) applyMigration(raw, file, readFileSync(new URL(file, dir), "utf8"));
    raw.exec(`INSERT INTO projects (id,name,description,group_id,owner_id,visibility,status,progress) VALUES ('p1','P','','grp_general','usr_admin','group','active',0);
      INSERT INTO stages (id,project_id,name,color,position) VALUES ('s1','p1','進行中','#888',0);
      INSERT INTO tasks (id,project_id,stage_id,title,position) VALUES ('t1','p1','s1','T',0);
      INSERT INTO agent_connections (id,company_id,name,endpoint_url,signing_secret_ciphertext,created_by) VALUES ('a1','co_uic','agent','https://x.example/h','v1:x','usr_admin');
      INSERT INTO agent_schedules (id,company_id,project_id,task_id,connection_id,instruction,frequency,time_of_day,next_run_at,created_by) VALUES ('s1','co_uic','p1','t1','a1','x','daily','09:00','2099-01-01T00:00:00Z','usr_admin');
      INSERT INTO automation_rules (id,project_id,name,trigger_type,action_type,action_param_agent,created_by) VALUES ('r1','p1','派工','task_done','call_agent','a1','usr_admin');`);
    for (const file of files.filter((name) => name >= "0039")) applyMigration(raw, file, readFileSync(new URL(file, dir), "utf8"));
    expect(raw.prepare("SELECT delivery FROM agent_connections WHERE id='a1'").get()).toEqual({ delivery: "webhook" });
    expect(raw.prepare("SELECT COUNT(*) AS n FROM agent_schedules").get()).toEqual({ n: 1 });
    expect(raw.prepare("SELECT action_param_agent FROM automation_rules WHERE id='r1'").get()).toEqual({ action_param_agent: "a1" });
    expect(() => raw.exec("INSERT INTO agent_connections (id,company_id,name,endpoint_url,signing_secret_ciphertext,created_by,delivery) VALUES ('a2','co_uic','x','','','usr_admin','email')")).toThrow();
  });
});

describe("migration 0040：個人專用", () => {
  it("既有 agent 預設不是個人專用；只接受 0 或 1", () => {
    const raw = new DatabaseSync(":memory:");
    raw.exec("PRAGMA foreign_keys = ON");
    const dir = new URL("../migrations/", import.meta.url);
    const files = readdirSync(dir).filter((name) => name.endsWith(".sql")).sort();
    for (const file of files.filter((name) => name < "0040")) applyMigration(raw, file, readFileSync(new URL(file, dir), "utf8"));
    raw.exec("INSERT INTO agent_connections (id,company_id,name,endpoint_url,signing_secret_ciphertext,created_by) VALUES ('a1','co_uic','agent','https://x.example/h','v1:x','usr_admin')");
    for (const file of files.filter((name) => name >= "0040")) applyMigration(raw, file, readFileSync(new URL(file, dir), "utf8"));
    expect(raw.prepare("SELECT personal FROM agent_connections WHERE id='a1'").get()).toEqual({ personal: 0 });
    expect(() => raw.exec("UPDATE agent_connections SET personal=2 WHERE id='a1'")).toThrow();
  });
});
