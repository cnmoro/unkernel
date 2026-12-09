#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 cnmoro
"""A real GTK window, managed by xfwm4, for clipboard and mouse-drag checks."""
import ctypes as c
import json
import os
import sys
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
bind(gtk, 'gtk_widget_show_all', None, [ptr])(window)
focus(entry)

# Query actual client and xfwm4 frame geometry from X11.
display = bind(x, 'XOpenDisplay', ptr, [c.c_char_p])(None)
root = bind(x, 'XDefaultRootWindow', ulong, [ptr])(display)
sync = bind(x, 'XSync', integer, [ptr, integer])
query = bind(x, 'XQueryTree', integer, [ptr, ulong, c.POINTER(ulong), c.POINTER(ulong), c.POINTER(c.POINTER(ulong)), c.POINTER(uint)])
translate = bind(x, 'XTranslateCoordinates', integer, [ptr, ulong, ulong, integer, integer, c.POINTER(integer), c.POINTER(integer), c.POINTER(ulong)])
geometry = bind(x, 'XGetGeometry', integer, [ptr, ulong, c.POINTER(ulong), c.POINTER(integer), c.POINTER(integer), c.POINTER(uint), c.POINTER(uint), c.POINTER(uint), c.POINTER(uint)])
atom = bind(x, 'XInternAtom', ulong, [ptr, c.c_char_p, integer])
owner = bind(x, 'XGetSelectionOwner', ulong, [ptr, ulong])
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
            result = {'selection': [start.value, end.value], 'client': rect(xid), 'frame': rect(parent.value), 'entry': {'x': alloc.x, 'y': alloc.y, 'width': alloc.width, 'height': alloc.height}, 'text': get_text(entry).decode(), 'compositor': bool(owner(display, atom(display, b'_NET_WM_CM_S0', 0))), 'command': last_command}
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
