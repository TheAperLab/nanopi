// Coreutils can silently skip attributes listed in /etc/xattr.conf.
// Both callers verify the SELinux label separately.
export const copyLinuxFileAttributes = `
import os
import sys

def attributes(path):
    return {
        name: os.getxattr(path, name, follow_symlinks=False)
        for name in os.listxattr(path, follow_symlinks=False)
        if name != "security.selinux"
    }

source, destination = sys.argv[1:]
original = attributes(source)
staged = attributes(destination)
for name, value in original.items():
    if staged.get(name) != value:
        os.setxattr(destination, name, value, follow_symlinks=False)
if attributes(destination) != original:
    sys.exit("The staged file's extended attributes differ from the original.")
`;
