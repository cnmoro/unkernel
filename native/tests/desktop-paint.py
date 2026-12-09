#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 cnmoro
"""Deterministic X11 movement/repaint workload; no extra guest packages."""
import ctypes as c
import json
import time
import sys
x = c.CDLL('libX11.so.6')
def bind(name, result, args):
 f=getattr(x,name); f.restype=result; f.argtypes=args; return f
ptr=c.c_void_p; ul=c.c_ulong; i=c.c_int; ui=c.c_uint
open_display=bind('XOpenDisplay',ptr,[c.c_char_p]); root=bind('XDefaultRootWindow',ul,[ptr])
create=bind('XCreateSimpleWindow',ul,[ptr,ul,i,i,ui,ui,ui,ul,ul])
map_window=bind('XMapRaised',i,[ptr,ul]); move=bind('XMoveWindow',i,[ptr,ul,i,i])
background=bind('XSetWindowBackground',i,[ptr,ul,ul]);clear=bind('XClearWindow',i,[ptr,ul])
sync=bind('XSync',i,[ptr,i]); destroy=bind('XDestroyWindow',i,[ptr,ul])
# Override-redirect prevents XFCE positioning the deterministic test surface.
class Attr(c.Structure):
 _fields_=[('background_pixmap',ul),('background_pixel',ul),('border_pixmap',ul),('border_pixel',ul),('bit_gravity',i),('win_gravity',i),('backing_store',i),('backing_planes',ul),('backing_pixel',ul),('save_under',i),('event_mask',c.c_long),('do_not_propagate_mask',c.c_long),('override_redirect',i),('colormap',ul),('cursor',ul)]
change=bind('XChangeWindowAttributes',i,[ptr,ul,ul,c.POINTER(Attr)])
d=open_display(None); assert d
parent=create(d,root(d),10,10,900,550,0,0,0x223344)
a=Attr();a.override_redirect=1;change(d,parent,1<<9,c.byref(a))
child=create(d,parent,100,100,240,180,0,0,0xdd4422)
marker=create(d,parent,0,0,50,50,0,0,0x0ab45a)
if len(sys.argv)>2:
 visual=bind('XDefaultVisual',ptr,[ptr,i])(d,0)
 raw=c.create_string_buffer(open(sys.argv[2],'rb').read())
 image=bind('XCreateImage',ptr,[ptr,ptr,ui,i,i,ptr,ui,ui,i,i])(d,visual,24,2,0,raw,900,550,32,0)
 pixmap=bind('XCreatePixmap',ul,[ptr,ul,ui,ui,ui])(d,parent,900,550,24)
 gc=bind('XCreateGC',ptr,[ptr,ul,ul,ptr])(d,pixmap,0,None)
 bind('XPutImage',i,[ptr,ul,ptr,ptr,i,i,i,i,ui,ui])(d,pixmap,gc,image,0,0,0,0,900,550)
 bind('XSetWindowBackgroundPixmap',i,[ptr,ul,ul])(d,parent,pixmap)
map_window(d,parent);map_window(d,child);map_window(d,marker);sync(d,0)
while not __import__('os').path.exists(sys.argv[1]+'.start'):
 map_window(d,parent);sync(d,0);time.sleep(.05)
start=time.monotonic()
for n in range(1,61):
 map_window(d,parent)
 move(d,child,100+(n%20)*20,100+(n%10)*10)
 background(d,marker,((n+10)<<16)|0xb45a); clear(d,marker);sync(d,0)
 time.sleep(1/30)
print(json.dumps({'paintMs':round((time.monotonic()-start)*1000),'frames':60}),flush=True)
# Keep final image visible until the host has checked the exposed areas.
while not __import__('os').path.exists(sys.argv[1]):
 map_window(d,parent);sync(d,0);time.sleep(.05)
destroy(d,parent);sync(d,0)

open(sys.argv[1]+'.done','w').write('done')
