//! A background completion the model already read must not come back when the
//! session is resumed, whichever order its saves reached the disk in.

use std::sync::Arc;
use std::time::Duration;

use evot::agent::orphaned_tasks::delivered_completions;
use evot::agent::snapshot_writer::SnapshotWriter;
use evot::agent::Agent;
use evot::conf::Config;
use evot::types::TranscriptEntry;
use evot::types::TranscriptItem;
use evot_engine::tools::PersistedMessage;
use parking_lot::Mutex;
use tokio::sync::Semaphore;

type TestResult = Result<(), Box<dyn std::error::Error>>;

const SESSION_ID: &str = "019a0000-0000-7000-8000-000000000131";

fn notice(task_id: &str, status: &str) -> String {
    format!("<task-notification>\n<task-id>{task_id}</task-id>\n<status>{status}</status>\n<summary>done</summary>\n</task-notification>")
}

fn pending(sender_id: &str, completion: bool) -> PersistedMessage {
    PersistedMessage {
        sender_id: sender_id.into(),
        text: notice(sender_id, "completed"),
        wakes_agent: true,
        mid_turn_eligible: true,
        priority: 1,
        marks_sender_claimed: completion,
        triggers_early_cancel: true,
    }
}

fn tool_result(tool_name: &str, task_id: &str, status: &str) -> TranscriptItem {
    TranscriptItem::ToolResult {
        tool_call_id: "call".into(),
        tool_name: tool_name.into(),
        content: String::new(),
        is_error: false,
        details: serde_json::json!({"task_id": task_id, "status": status}),
    }
}

fn user(text: String) -> TranscriptItem {
    TranscriptItem::User {
        text,
        content: Vec::new(),
        provenance: None,
    }
}

#[tokio::test]
async fn a_slow_write_cannot_land_after_the_removal_that_follows_it() -> TestResult {
    let disk = Arc::new(Mutex::new(Vec::new()));
    let history = Arc::new(Mutex::new(Vec::new()));
    let started = Arc::new(Semaphore::new(0));
    let release = Arc::new(Semaphore::new(0));
    let writer = {
        let (disk, history) = (disk.clone(), history.clone());
        let (started, release) = (started.clone(), release.clone());
        SnapshotWriter::new("test", move |_, items: Vec<u32>| {
            let (disk, history) = (disk.clone(), history.clone());
            let (started, release) = (started.clone(), release.clone());
            Box::pin(async move {
                started.add_permits(1);
                if !items.is_empty() {
                    release.acquire().await.map(|permit| permit.forget()).ok();
                }
                history.lock().push(items.clone());
                *disk.lock() = items;
                Ok(())
            })
        })
    };

    writer.submit("a".into(), vec![1]);
    tokio::time::timeout(Duration::from_secs(5), started.acquire())
        .await??
        .forget();
    writer.submit("a".into(), vec![1, 2]);
    writer.submit("a".into(), Vec::new());
    // Another session is not held up by this one's slow write.
    writer.submit("b".into(), Vec::new());
    tokio::time::timeout(Duration::from_secs(5), started.acquire())
        .await??
        .forget();
    release.add_permits(2);
    tokio::time::timeout(Duration::from_secs(5), started.acquire())
        .await??
        .forget();
    tokio::task::yield_now().await;

    assert!(disk.lock().is_empty());
    // The superseded middle snapshot is never written.
    assert_eq!(*history.lock(), vec![vec![], vec![1], vec![]]);

    // A drained session starts a fresh write on its next snapshot.
    writer.submit("a".into(), vec![3]);
    tokio::time::timeout(Duration::from_secs(5), async {
        while *disk.lock() != vec![3] {
            tokio::task::yield_now().await;
        }
    })
    .await?;
    Ok(())
}

#[test]
fn delivered_completions_follow_the_latest_life_of_each_task() {
    let items = [
        tool_result("bash", "task-1", "running"),
        tool_result("manage_task", "task-1", "completed"),
        tool_result("bash", "task-2", "running"),
        user(notice("task-2", "failed")),
        tool_result("bash", "task-3", "running"),
        tool_result("manage_task", "task-3", "running"),
        user(notice("task-3", "running")),
        // The id is taken again after its first run was delivered.
        tool_result("manage_task", "task-4", "completed"),
        tool_result("bash", "task-4", "running"),
        // Tools are recorded under the name the model saw, which varies by
        // provider and evot version.
        tool_result("Bash", "task-5", "running"),
        tool_result("ManageTask", "task-5", "completed"),
        tool_result("TaskOutput", "task-6", "timed_out"),
        tool_result("task_stop", "task-7", "killed"),
    ];
    let mut delivered = delivered_completions(&items)
        .into_iter()
        .collect::<Vec<_>>();
    delivered.sort();
    assert_eq!(delivered, [
        "task-1", "task-2", "task-5", "task-6", "task-7"
    ]);
}

#[tokio::test]
async fn resuming_drops_delivered_completions_and_keeps_the_rest() -> TestResult {
    let dir = tempfile::tempdir()?;
    let agent = Agent::new(
        &Config::new(dir.path().to_path_buf()),
        dir.path().to_string_lossy().as_ref(),
    )?;
    let storage = agent.storage();
    let items = [
        tool_result("bash", "task-131", "running"),
        tool_result("manage_task", "task-131", "completed"),
        tool_result("bash", "task-140", "running"),
        user(notice("subagent-7", "completed")),
    ];
    storage
        .append_entries(
            items
                .into_iter()
                .enumerate()
                .map(|(index, item)| {
                    TranscriptEntry::new(SESSION_ID.into(), None, index as u64 + 1, 1, item)
                })
                .collect(),
        )
        .await?;
    // `subagent-7` can report more than once, so an earlier report proves nothing.
    storage
        .save_pending_messages(SESSION_ID, vec![
            pending("task-131", true),
            pending("task-140", true),
            pending("subagent-7", false),
        ])
        .await?;

    agent.restore_session_schedules(SESSION_ID).await?;

    assert_eq!(agent.pending_process_notifications(SESSION_ID), 2);
    Ok(())
}

#[tokio::test]
async fn resuming_with_only_delivered_completions_does_not_wake_the_agent() -> TestResult {
    let dir = tempfile::tempdir()?;
    let agent = Agent::new(
        &Config::new(dir.path().to_path_buf()),
        dir.path().to_string_lossy().as_ref(),
    )?;
    let storage = agent.storage();
    storage
        .append_entries(vec![TranscriptEntry::new(
            SESSION_ID.into(),
            None,
            1,
            1,
            tool_result("ManageTask", "task-131", "completed"),
        )])
        .await?;
    storage
        .save_pending_messages(SESSION_ID, vec![pending("task-131", true)])
        .await?;

    agent.restore_session_schedules(SESSION_ID).await?;

    assert!(!agent.wait_for_process_wake(SESSION_ID, 0, 100).await);
    tokio::time::timeout(Duration::from_secs(5), async {
        while !storage.load_pending_messages(SESSION_ID).await?.is_empty() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        Ok::<_, evot::base::error::EvotError>(())
    })
    .await??;
    Ok(())
}
