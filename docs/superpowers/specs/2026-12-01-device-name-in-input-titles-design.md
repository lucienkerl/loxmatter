# Device name in input titles

Date: 1 December 2026. Amends "Two-way project sync" (2026-11-08) and the
rule from 2026-09-24, design section 3.3, that a sync never writes an
existing object's `Title`.

## 1. The problem

A virtual input's `Title` was the bare signal title: `occupancy`, `press`,
`voltage`. The device's name lived only on the container ("Matter — Flur
Bewegungsmelder"). Loxone Config shows the container in the periphery
tree, but a block in a program shows only the input's own title. With
three motion sensors wired to one presence block the user saw three inputs
called "occupancy" and could not tell which device had fired.

## 2. The new title

`export.signals.input_title` puts the device's label first:

```
Flur Bewegungsmelder – occupancy
Taster Küche – press
Taster Küche – press counter
```

The separator is an en dash with spaces, distinct from the em dash of the
container's "Matter — <label>". A device without a label keeps the bare
signal title rather than a title that starts with a dash. The online input
already read "<label> reachable" and is unchanged.

The room is not part of the title. Loxone keeps the room on each object
(`IoData.Pr`), and the sync already puts it there; a label is usually
chosen to name the place anyway ("Flur Bewegungsmelder"). Repeating it would
only lengthen every name.

No length limit is applied. Loxone Config takes long titles, and the
container title has always carried the full label. Shortening would need a
rule for what to cut, which is better decided on a real complaint.

## 3. Existing project files

Objects are found by the key in `Check`, never by title, so nothing that is
already wired breaks: the old title simply stays until something changes
it. Two paths change it:

- **Template import (ZIP).** A new import creates new objects with the new
  titles. Already imported objects are not touched by Loxone Config.
- **Project sync.** Each `LoxoneInput` carries `previous_titles`, the
  titles loxmatter itself gave it before this change: the bare signal
  title, and for a counter the counter title in both languages. When an
  existing input's `Title` is exactly one of them, the plan lists the input
  as updated with a `Title` change, and the patch rewrites it. Any other
  title is one the user chose in Loxone Config, and section 3.3 of
  2026-09-24 still holds for it: the sync leaves it alone. `Title` is
  therefore not added to `MANAGED_INPUT_CMD_ATTRS`.

After that sync the file carries the new title, which is not among
`previous_titles`, so a second sync plans nothing.

`diff._title_collision` (a damaged key whose object is found by title)
checks the previous titles as well, so a file from before this change is
still recognised.

## 4. Not covered

A later change of the device's label in loxmatter does not rename inputs
that already carry "<old label> – …". The container rename of the two-way
sync (2026-11-08, section "Name") would be the place to extend if that
turns out to matter.
