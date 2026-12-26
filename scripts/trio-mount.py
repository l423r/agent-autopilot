"""Publish an already read-only Linux bind mount in one operation."""
import ctypes
import os
import sys

AT_FDCWD = -100
AT_EMPTY_PATH = 0x1000
OPEN_TREE_CLONE = 1
MOUNT_ATTR_RDONLY = 1
MOVE_MOUNT_F_EMPTY_PATH = 4


def checked(result):
    if result < 0:
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))
    return result


def attach(source, target=None):
    libc = ctypes.CDLL(None, use_errno=True)
    fd = checked(libc.open_tree(AT_FDCWD, os.fsencode(source), OPEN_TREE_CLONE | os.O_CLOEXEC))
    try:
        # struct mount_attr: attr_set, attr_clr, propagation, userns_fd.
        attrs = (ctypes.c_uint64 * 4)(MOUNT_ATTR_RDONLY, 0, 0, 0)
        checked(libc.mount_setattr(fd, b"", AT_EMPTY_PATH, ctypes.byref(attrs), ctypes.sizeof(attrs)))
        move = libc.move_mount
        if not os.fstatvfs(fd).f_flag & os.ST_RDONLY:
            raise RuntimeError("writable clone")
        if target is not None:
            checked(move(fd, b"", AT_FDCWD, os.fsencode(target), MOVE_MOUNT_F_EMPTY_PATH))
    finally:
        os.close(fd)


if __name__ == "__main__":
    attach(*sys.argv[1:])
