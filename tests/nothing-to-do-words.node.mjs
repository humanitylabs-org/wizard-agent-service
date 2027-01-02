// Issue 1106: which words mean the owner has nothing to do. A real step always wins.
import test from 'node:test'
import assert from 'node:assert/strict'
import { nothingToDo } from '../server/nothing-to-do.mjs'

const NOTHING = `Nothing to do yet; prep starts after version 2 ships
Nothing to do yet
Nothing needed from you
Nothing needed
nothing needed from you right now
Nothing is needed from you. Version 2 is building
Nothing for you to do
There is nothing for you to do yet
Nothing for you yet
Nothing yet
Nothing yet, the build is running
Nothing required
Nothing you need to do
There's nothing you have to do here
Nothing to approve yet. Glenn still has the draft
Nothing else to do on your side
Nothing left to do
No action needed
No action is required
No action required from you; the update goes out tonight
No action needed. Update goes out tonight
No reply needed
No need to do anything
No need to reply, the fix is on its way
You don't need to do anything
You don’t need to do anything yet. The release is on its way
Waiting on the next release
Waiting for the build to finish
Waiting for version 2 to ship
Waiting on Glenn's answer
Waiting on Miguel to approve the release
Waiting for Apple's review
Work is waiting on another person
The fix is waiting for the nightly run
Keyboard prep starts after version 2 ships
Prep starts once version 2 is out
The import resumes when the server is back
Waiting for the phone release, then testing continues
Nothing to do yet; I'll update your phone tonight
Nothing needed from you. Glenn will send it tomorrow
Waiting for the scheduled 9am step
Nothing to do until version 2 ships
Nothing to do right now because the build is still running
Nothing to do on the server; the build is running and lands tonight
Nothing needed from you, I'll keep an eye on it
Still waiting for the nightly run
No action needed: the backup finished and everything works
Nothing for you to do until Friday
The import is waiting on the server
Nothing for you here; the nightly import picks it up
No action needed from you. I check again tomorrow
No need to do anything, the box restarts by itself
Waiting for a later step
Nothing to do yet, starts after version 2 ships
No action needed, this was just an update`.split('\n')

const STEPS = `Phone update for everyone is ready. Reply ship to send it
Two desk layouts to choose from. Pick A or B
Pick A or B
Accept the invite in Gmail
Nothing to do yet except approve the draft
Nothing to do but sign the form
Nothing else needed, only your OK
No need to reinstall, just restart the app
No need to reinstall just reply ok
You don't need to reinstall. Open Settings and sign in
Nothing can ship until you approve it
Nothing happens until you reply go
Nothing to do until you pick a date
Nothing imported yet. The bank login expired
Nothing found yet. Which folder should I use?
Waiting for you to pick a date
Waiting on your answer
Waiting for approval
Waiting for the release approval
Waiting for sign-in on the server
Waiting for the WhatsApp QR to be scanned
Waiting for WhatsApp sign-in
Waiting for the update to be approved
Work starts after you reply go
Work starts once approved
Build starts once the deposit is paid
The fix is ready. Waiting for the release: reply ship
Decide whether to ship the desks preview
Fix plan is ready. Reply build to implement it
Waiting on Glenn. Want me to chase him?
Waiting for Glenn's answer. Reply chase to nudge him
Sam waits for your yes today
Nothing to install. To send it, reply ship
No decision needed on A. B needs your decision
No action needed on the server, but please update your phone
Update the app. Nothing else to do
Desk design: A or B. Work starts after
Nothing wrong found. Install the update
Nothing is working. Restart the box
Try it
An update is waiting. Restart it in Console
Rent payment failed
Waiting for payment before the build starts
Nothing needed from you beyond signing the contract
Tell me when to start; nothing to do before that
Your box is out of space. Nothing to do automatically, free some space
No reply needed if A is fine, otherwise reply B
Let me know which one. Nothing else needed
Waiting for the bank to send a code, enter it in Money
Waiting for the release. Plug in the phone
Nothing to do on the server; the next step is to restart your phone
Nothing to do on the server; what remains is to restart the phone
Nothing to do here. A restart of the phone is needed
Nothing to do on the server. Afterwards restart your phone
Nothing needed on the server; the contract must be signed
Nothing to do yet; only the signature is missing
Waiting for the build. The phone needs a restart
Waiting for the update to be installed on the phone
Waiting for the build to be tested on a real phone
Waiting for the server to be restarted
Nothing else needed, just a yes
Nothing needed but a yes from you
Nothing to do but the photo upload
Nothing to do. Only the contract signature
Card on file failed. No other action needed
Waiting for the bank details
Waiting for the server address
Waiting for the new build. Close and reopen the app
Nothing to do on the server. Refresh the page
Nothing else to do. Ship it when ready
Nothing to do here. Unmute the speaker
Nothing to do yet. Whisper the word to the box
Nothing to do on the box. Glue the sensor back when it is dry
Import starts once the file is uploaded
Setup continues once the box is unpacked
Nothing to do but wait. Photo of the receipt
Nothing to do on the server, hit the big button
No action needed on the box. Fresh batteries for the sensor please
Waiting on Glenn. Ping him
No need to call. Text Sam instead
Nothing to do until the box is plugged in
Waiting for the server key`.split('\n')

for (const ask of NOTHING) test(`an update: ${ask}`, () => assert.equal(nothingToDo(ask), true))
for (const ask of STEPS) test(`still a step: ${ask}`, () => assert.equal(nothingToDo(ask), false))
test('empty and clipped text is never called an update', () => {
  for (const ask of ['', null, undefined, 5, 'Nothing to do yet; the long story goes on and then rep…']) assert.equal(nothingToDo(ask), false)
})
