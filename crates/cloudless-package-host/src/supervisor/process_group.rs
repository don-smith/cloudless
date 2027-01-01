//! One Package Process and every process it starts, ended together.
//!
//! Unix uses a process group, which outlives a Host that crashes, so the Host records a lease
//! and reconciles it at the next start. Windows uses a job object that ends its processes when
//! its last handle closes. Only the Host holds that handle, so a crashed Host leaves nothing.

use tokio::process::{Child, Command};

#[cfg(unix)]
#[derive(Clone)]
pub(super) struct ProcessGroup(i32);

#[cfg(unix)]
impl ProcessGroup {
    pub(super) fn prepare(command: &mut Command) {
        std::os::unix::process::CommandExt::process_group(command.as_std_mut(), 0);
    }

    /// The group a prepared child leads.
    pub(super) fn of(child: &Child) -> Option<Self> {
        i32::try_from(child.id()?).ok().map(Self)
    }

    /// The group a lease from an earlier Host recorded.
    pub(super) const fn recorded(id: i32) -> Self {
        Self(id)
    }

    /// The identity a lease records.
    pub(super) const fn id(&self) -> i32 {
        self.0
    }

    pub(super) fn terminate(&self, force: bool) {
        use nix::sys::signal::{Signal, killpg};
        let signal = if force {
            Signal::SIGKILL
        } else {
            Signal::SIGTERM
        };
        let _ = killpg(nix::unistd::Pid::from_raw(self.0), signal);
    }
}

#[cfg(windows)]
#[derive(Clone)]
pub(super) struct ProcessGroup {
    id: i32,
    job: std::sync::Arc<std::sync::Mutex<Option<win32job::Job>>>,
}

#[cfg(windows)]
impl ProcessGroup {
    pub(super) fn prepare(command: &mut Command) {
        // A Backend is a console program; without this each one opens a console window.
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }

    /// Puts a new child in its own job. A Backend starts nothing before the handshake, which
    /// follows, so no descendant escapes the job.
    pub(super) fn of(child: &Child) -> Option<Self> {
        let id = i32::try_from(child.id()?).ok()?;
        let mut limits = win32job::ExtendedLimitInfo::new();
        limits.limit_kill_on_job_close();
        let job = win32job::Job::create_with_limit_info(&limits).ok()?;
        job.assign_process(child.raw_handle()? as isize).ok()?;
        Some(Self {
            id,
            job: std::sync::Arc::new(std::sync::Mutex::new(Some(job))),
        })
    }

    pub(super) const fn id(&self) -> i32 {
        self.id
    }

    /// Ends the job. Windows has no request to a windowless process that matches `SIGTERM`; the
    /// protocol's own shutdown message, sent before this, is what lets a Backend finish.
    pub(super) fn terminate(&self, _force: bool) {
        drop(
            self.job
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .take(),
        );
    }
}

#[cfg(all(test, windows))]
mod tests {
    use tokio::io::{AsyncBufReadExt as _, BufReader};

    use super::*;

    /// A command prompt that starts a long-lived child and then waits for it.
    fn family() -> (Child, ProcessGroup) {
        let mut command = Command::new("cmd.exe");
        command
            .args(["/c", "echo started & ping -n 600 127.0.0.1"])
            .stdout(std::process::Stdio::piped());
        ProcessGroup::prepare(&mut command);
        let child = command.spawn().unwrap();
        let group = ProcessGroup::of(&child).unwrap();
        (child, group)
    }

    /// The output pipe reaches its end only when every process that holds it has ended, so this
    /// proves the grandchild ended too.
    async fn ends_with_its_descendants(end: impl FnOnce(ProcessGroup)) {
        let (mut child, group) = family();
        let mut output = BufReader::new(child.stdout.take().unwrap()).lines();
        // `ping` prints only after it starts, so the second line proves the grandchild runs.
        for _ in 0..2 {
            output.next_line().await.unwrap().unwrap();
        }
        end(group);
        let ended = async {
            while output.next_line().await.unwrap().is_some() {}
            child.wait().await.unwrap();
        };
        tokio::time::timeout(std::time::Duration::from_secs(30), ended)
            .await
            .expect("the whole job must end");
    }

    #[tokio::test]
    async fn terminating_ends_a_backend_and_its_descendants() {
        ends_with_its_descendants(|group| group.terminate(false)).await;
    }

    /// A Host that crashes closes its handles without terminating anything.
    #[tokio::test]
    async fn losing_the_last_handle_ends_a_backend_and_its_descendants() {
        ends_with_its_descendants(drop).await;
    }
}
