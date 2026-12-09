#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 cnmoro
"""A real GTK window, managed by xfwm4, for clipboard and mouse-drag checks."""
import ctypes as c
import json
import os
import sys
import time
from pathlib import Path

folder = Path(sys.argv[1])
gtk = c.CDLL('libgtk-3.so.0')
gdk = c.CDLL('libgdk-3.so.0')
glib = c.CDLL('libglib-2.0.so.0')
gobject = c.CDLL('libgobject-2.0.so.0')
x = c.CDLL('libX11.so.6')
ptr, integer, uint, ulong = c.c_void_p, c.c_int, c.c_uint, c.c_ulong

def bind(lib, name, result, args):
    fn = getattr(lib, name)
    fn.restype, fn.argtypes = result, args
    return fn

bind(gtk, 'gtk_init', None, [ptr, ptr])(None, None)
window = bind(gtk, 'gtk_window_new', ptr, [integer])(0)
bind(gtk, 'gtk_window_set_title', None, [ptr, c.c_char_p])(window, b'Unkernel interaction probe')
bind(gtk, 'gtk_window_set_default_size', None, [ptr, integer, integer])(window, 600, 320)
bind(gtk, 'gtk_window_move', None, [ptr, integer, integer])(window, 100, 100)
bind(gtk, 'gtk_container_set_border_width', None, [ptr, uint])(window, 12)
box = bind(gtk, 'gtk_box_new', ptr, [integer, integer])(1, 8)
add = bind(gtk, 'gtk_container_add', None, [ptr, ptr])
add(window, box)
entry = bind(gtk, 'gtk_entry_new', ptr, [])()
pack = bind(gtk, 'gtk_box_pack_start', None, [ptr, ptr, integer, integer, uint])
pack(box, entry, 0, 0, 0)
label = bind(gtk, 'gtk_label_new', ptr, [c.c_char_p])(('Drag this real XFCE window.\n' + '\n'.join('Developer desktop: ' + str(n) + ' — render and clipboard test' for n in range(10))).encode())
pack(box, label, 1, 1, 0)
set_text = bind(gtk, 'gtk_entry_set_text', None, [ptr, c.c_char_p])
get_text = bind(gtk, 'gtk_entry_get_text', c.c_char_p, [ptr])
select_text = bind(gtk, 'gtk_editable_select_region', None, [ptr, integer, integer])
focus = bind(gtk, 'gtk_widget_grab_focus', None, [ptr])
present = bind(gtk, 'gtk_window_present', None, [ptr])
set_text(entry, b'initial guest text')
key_events = []
key_callback_type = c.CFUNCTYPE(integer, ptr, ptr, ptr)
@key_callback_type
def key_event(widget, event, data):
    keyval, modifiers = uint(), uint()
    bind(gdk, 'gdk_event_get_keyval', integer, [ptr, c.POINTER(uint)])(event, c.byref(keyval))
    bind(gdk, 'gdk_event_get_state', integer, [ptr, c.POINTER(uint)])(event, c.byref(modifiers))
    key_events.append({'keyval': keyval.value, 'modifiers': modifiers.value})
    del key_events[:-30]
    return 0
bind(gobject, 'g_signal_connect_data', ulong, [ptr, c.c_char_p, key_callback_type, ptr, ptr, integer])(window, b'key-press-event', key_event, None, None, 0)

# Query actual client and xfwm4 frame geometry from X11.
display = bind(x, 'XOpenDisplay', ptr, [c.c_char_p])(None)
root = bind(x, 'XDefaultRootWindow', ulong, [ptr])(display)
sync = bind(x, 'XSync', integer, [ptr, integer])
query = bind(x, 'XQueryTree', integer, [ptr, ulong, c.POINTER(ulong), c.POINTER(ulong), c.POINTER(c.POINTER(ulong)), c.POINTER(uint)])
translate = bind(x, 'XTranslateCoordinates', integer, [ptr, ulong, ulong, integer, integer, c.POINTER(integer), c.POINTER(integer), c.POINTER(ulong)])
geometry = bind(x, 'XGetGeometry', integer, [ptr, ulong, c.POINTER(ulong), c.POINTER(integer), c.POINTER(integer), c.POINTER(uint), c.POINTER(uint), c.POINTER(uint), c.POINTER(uint)])
atom = bind(x, 'XInternAtom', ulong, [ptr, c.c_char_p, integer])
owner = bind(x, 'XGetSelectionOwner', ulong, [ptr, ulong])
get_property = bind(x, 'XGetWindowProperty', integer, [ptr, ulong, ulong, c.c_long, c.c_long, integer, ulong, c.POINTER(ulong), c.POINTER(integer), c.POINTER(ulong), c.POINTER(ulong), c.POINTER(ptr)])
def property_values(win, name):
    actual, count, remaining = ulong(), ulong(), ulong()
    fmt, data = integer(), ptr()
    get_property(display, win, atom(display, name, 0), 0, 4096, 0, 0, c.byref(actual), c.byref(fmt), c.byref(count), c.byref(remaining), c.byref(data))
    result = list(c.cast(data, c.POINTER(ulong))[:count.value]) if data and fmt.value == 32 else []
    if data: bind(x, 'XFree', integer, [ptr])(data)
    return result

if os.environ.get('REQUIRE_DESKTOP') == '1':
    deadline = time.monotonic() + 60
    while not owner(display, atom(display, b'_NET_DESKTOP_MANAGER_S0', 0)):
        if time.monotonic() > deadline: raise RuntimeError('XFCE desktop manager did not become ready')
        time.sleep(.1)

# Compare exposed wallpaper, not a terminal that may repaint asynchronously.
# Minimize ordinary existing windows before taking the reference screenshot.
excluded = {atom(display, name, 0) for name in (b'_NET_WM_WINDOW_TYPE_DESKTOP', b'_NET_WM_WINDOW_TYPE_DOCK')}
for client in property_values(root, b'_NET_CLIENT_LIST'):
    if not excluded.intersection(property_values(client, b'_NET_WM_WINDOW_TYPE')):
        bind(x, 'XIconifyWindow', integer, [ptr, ulong, integer])(display, client, 0)
sync(display, 0)
(folder / 'background-ready').touch()
deadline = time.monotonic() + 90
while not (folder / 'show-window').exists():
    if time.monotonic() > deadline: raise RuntimeError('Reference screenshot handshake timed out')
    time.sleep(.05)
bind(gtk, 'gtk_widget_show_all', None, [ptr])(window)
focus(entry)
get_gdk_window = bind(gtk, 'gtk_widget_get_window', ptr, [ptr])
get_xid = bind(gdk, 'gdk_x11_window_get_xid', ulong, [ptr])
class Allocation(c.Structure):
    _fields_ = [('x', integer), ('y', integer), ('width', integer), ('height', integer)]
allocation = bind(gtk, 'gtk_widget_get_allocation', None, [ptr, c.POINTER(Allocation)])

def rect(win):
    rr, child = ulong(), ulong()
    xx, yy, dx, dy = integer(), integer(), integer(), integer()
    width, height, border, depth = uint(), uint(), uint(), uint()
    geometry(display, win, c.byref(rr), c.byref(xx), c.byref(yy), c.byref(width), c.byref(height), c.byref(border), c.byref(depth))
    translate(display, win, root, 0, 0, c.byref(dx), c.byref(dy), c.byref(child))
    return {'x': dx.value, 'y': dy.value, 'width': width.value, 'height': height.value}

last_command, placed = None, False
callback_type = c.CFUNCTYPE(integer, ptr)
@callback_type
def tick(_):
    global last_command, placed
    try:
        if (folder / 'stop').exists():
            bind(gtk, 'gtk_main_quit', None, [])()
            return 0
        command_path = folder / 'command.json'
        if command_path.exists():
            command = command_path.read_text()
            if command != last_command:
                value = json.loads(command)
                if 'text' in value:
                    set_text(entry, value['text'].encode())
                    select_text(entry, 0, -1)
                present(window)
                focus(entry)
                last_command = command
        xid = get_xid(get_gdk_window(window))
        rr, parent, count = ulong(), ulong(), uint()
        children = c.POINTER(ulong)()
        query(display, xid, c.byref(rr), c.byref(parent), c.byref(children), c.byref(count))
        if children:
            bind(x, 'XFree', integer, [ptr])(children)
        if parent.value != root and not placed:
            placed = True
        if placed:
            alloc = Allocation()
            allocation(entry, c.byref(alloc))
            start, end = integer(), integer()
            bind(gtk, 'gtk_editable_get_selection_bounds', integer, [ptr, c.POINTER(integer), c.POINTER(integer)])(entry, c.byref(start), c.byref(end))
            result = {'selection': [start.value, end.value], 'client': rect(xid), 'frame': rect(parent.value), 'entry': {'x': alloc.x, 'y': alloc.y, 'width': alloc.width, 'height': alloc.height}, 'text': get_text(entry).decode(), 'compositor': bool(owner(display, atom(display, b'_NET_WM_CM_S0', 0))), 'desktopManager': bool(owner(display, atom(display, b'_NET_DESKTOP_MANAGER_S0', 0))), 'command': last_command}
            result['focused'] = bool(bind(gtk, 'gtk_widget_has_focus', integer, [ptr])(entry))
            result['keys'] = key_events
            temp = folder / 'state.tmp'
            temp.write_text(json.dumps(result))
            os.replace(temp, folder / 'state.json')
    except Exception as error:
        (folder / 'error.txt').write_text(str(error))
    return 1
bind(glib, 'g_timeout_add', uint, [uint, callback_type, ptr])(100, tick, None)
bind(gtk, 'gtk_main', None, [])()
sync(display, 0)
(folder / 'done').write_text('done')
