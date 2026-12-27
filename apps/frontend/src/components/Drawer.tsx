import { useEffect, useRef, type ReactNode } from 'react'
import { X } from 'lucide-react'

export function Drawer({ title, open, onClose, children }: { title: string; open: boolean; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    if (open && !dialog.open) dialog.showModal()
    if (!open && dialog.open) dialog.close()
  }, [open])
  return <dialog ref={ref} className="workspace-drawer" aria-label={title} onCancel={onClose}
    onClick={(event) => { if (event.target === event.currentTarget) onClose() }}>
    <div className="drawer-inner">
      <div className="drawer-title"><h2>{title}</h2><button className="button icon-button" type="button"
        onClick={onClose} aria-label="Schließen"><X size={20} aria-hidden /></button></div>
      {open && children}
    </div>
  </dialog>
}
