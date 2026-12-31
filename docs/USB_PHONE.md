# The USB phone (wizard-os#1916)

The main agent can use the Android phone plugged into the box, also when it runs in its own container (standard mode), where it has no adb, no USB device and no host shell.

**Off until the owner turns it on:** Settings › Try new features › USB phone (`wizard/usb-phone`). While it is off the agent has no phone tools and every call is refused. The switch is there because the text on the phone's screen goes to the agent's own model. Only the main agent gets the tools; other agents never do.

## How it works

The Agent Service asks the box's agent-runtime helper (`ops/agent-runtime/usb_phone.py`) over the socket it already uses for agents. The helper runs the box's own `adb`:

- the phone keeps the "Allow USB debugging" it already gave this box;
- scripts on the box that use the same phone keep working, because there is still one adb server;
- the agent's container gets no device and no new mount.

There is no tool for a free adb or shell command.

WizardOS installs and updates this helper in standard mode. When a phone tool says the helper is missing, old or installed by hand, run `wam agent-runtime` on the box: it sets the helper up, or says why it can't and what to do. In alongside mode the main agent already runs on the box and uses the box's adb directly; WizardOS installs no helper there and leaves one you installed yourself as it is.

| Tool | Does |
|---|---|
| `usb_phone_state` | attached and allowed, screen on or locked, battery, size, app in front; `apps: true` lists installed apps |
| `usb_phone_screen` | every text, label and control on the screen with its centre `x`, `y` (password fields come without their text) |
| `usb_phone_input` | `tap`, `swipe`, `type`, `key` |
| `usb_phone_open` | open an app by package name |
| `usb_phone_job` | `list`, `start` or `status` of a named job |

`type` takes plain English letters, digits and punctuation: Android's own `input text` can't type accents, emoji or line breaks.

## Setting it up on the box

1. `sudo apt install adb android-sdk-platform-tools-common` (the second package lets the box's user open the phone).
2. On the phone turn on Developer options › USB debugging, plug it in, and tap **Allow**.
3. Turn the switch on.

## Named jobs

A job is a command the owner wrote on the box, for example a script that needs the phone, files on the box or a systemd unit. The agent, or a schedule the agent runs, can start it by name. It can't change the command or add arguments, and no container can reach this file.

`~/.config/wizard-usb-phone/jobs.json`, writable only by the box's user (`chmod 700` the folder, `chmod 600` the file):

```json
{
  "jobs": {
    "daily-scan": {
      "about": "Starts the daily scan",
      "run": ["/usr/bin/systemctl", "--user", "start", "daily-scan.service"],
      "timeout_minutes": 10
    }
  }
}
```

- `run`: the command as a list; the first part is a full path. No shell reads it.
- `timeout_minutes`: 1 to 1440, 120 when left out. The job is stopped after that.
- Each job runs as its own systemd user unit (`wizard-phone-job-<name>`), one copy at a time, and keeps running while WizardOS updates.
- The last output and result are in `~/.local/state/wizard-usb-phone/`; `status` shows the agent the last 4 KB of the output.
