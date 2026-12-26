# Interface design

How pages should look and read, so a new one matches the rest. The shared parts
and their code are in [Shared interface](platform.md#shared-interface).

## Text

- Say each thing once. No line repeats the title, the switch or the column
  heading beside it.
- Use plain words for what happens: what a click changes, what stops working,
  what stays. Leave out reasons nobody acts on.
- Name a button for its action, such as Save footer. Name a state for what it
  is, such as Creating, not Running.
- A setting has one line of text. A sentence that only some people need goes
  behind a "?" beside the title, on hover, focus and tap. One nobody needs goes.
- Something to click looks it: a link inside text is underlined and has the link
  colour. When a line's own words can be the link, they are, such as "waiting for
  health check" opening the log; no extra word such as Log stands beside them.
- Text must stay true in the rare states too: nothing listed, a check that
  failed, a count of one.

## States

- A normal state is plain text in a list, and opens the line under a card's
  title, never beside the title. A box is for one that needs a look, work in
  progress, or a job in the queue.
- Certificates in the Sites list are the exception: every one has a box, and
  only the ones to look at have a colour.
- A setting gets a status line only when the server disagrees with the switch,
  something needs doing, or a fact changes what to do. The line says what to do,
  or that nothing needs doing.
- What matters only to someone who acts, such as a fingerprint, ports or paths,
  goes in a closed expander under that line.
- Amber is for something to do and red for something broken. Neither decorates.

## Buttons and dialogs

- A card has at most one solid button. When every row has the same main action,
  no row's is solid; the lesser one beside it is plain text.
- A dialog says the effect in one sentence, then at most three short lines, for
  exceptions only. Past three, it gives their number.
- Something to copy, such as a command, path or log, has Copy inside its block,
  at the top right, and in the middle of a block of one line. An action on that
  value, such as Rotate URL, is an icon beside it, and below it on a phone.
- An addon is enabled on the Addons page, which says what changes first. Other
  pages link there.

## Lists

- What needs a decision comes first, or sorts first.
- From six rows on, a list has a search, on a line under the card's header, or
  in the header when that has only a button or two.
- A row has a second line only when that row differs or needs something.
- On a computer, the step or reason stands beside the status. On a phone it goes
  below, and never pushes the row's button to a line of its own.

## Notices

- Show a notice only to the people who can act on it. One about a person's own
  account is for that person.
- A notice says why this person sees it, what to do, and when it goes away.
- If anyone signed in could hide a security notice, it cannot be dismissed. It
  ends by itself.

## Before a pull request

Look at each changed page at 1280, about 800 and 390px, in light and dark, and
in its rarer states. Put before and after images in the pull request, with the
same width and crop.
