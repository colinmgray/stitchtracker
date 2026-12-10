export type SavedProject = {
  id: string
  name: string
  file: File
}

function openProjects() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = window.indexedDB.open('stitchtracker-projects', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('projects', { keyPath: 'id' })
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

export async function loadProjects(): Promise<SavedProject[]> {
  const database = await openProjects()
  try {
    return await new Promise((resolve, reject) => {
      const request = database.transaction('projects').objectStore('projects').getAll()
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
  } finally {
    database.close()
  }
}

export async function saveProject(project: SavedProject): Promise<void> {
  const database = await openProjects()
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction('projects', 'readwrite')
      transaction.objectStore('projects').put(project)
      transaction.oncomplete = () => resolve()
      transaction.onabort = () => reject(transaction.error)
    })
  } finally {
    database.close()
  }
}
