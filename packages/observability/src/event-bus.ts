export type MausHubEvent =
  | {
      type: 'task.transition';
      taskId: string;
      platformId: string;
      from: string | null;
      to: string;
      at: string;
    }
  | {
      type: 'task.progress';
      taskId: string;
      platformId: string;
      message: string;
      at: string;
    }
  | {
      type: 'session.bound';
      bindingId: string;
      bindingKey: string;
      platformId: string;
      generation: number;
      at: string;
    }
  | {
      type: 'session.reset';
      bindingKey: string;
      platformId: string;
      previousGeneration: number;
      newGeneration: number;
      at: string;
    }
  | {
      type: 'delivery.updated';
      deliveryId: string;
      taskId: string;
      target: string;
      status: string;
      at: string;
    }
  | {
      type: 'confirmation.created';
      confirmationId: string;
      taskId: string | null;
      kind: string;
      reason: string;
      at: string;
    }
  | {
      type: 'health.updated';
      component: string;
      ok: boolean;
      reason?: string;
      at: string;
    };

export type MausHubEventListener = (event: MausHubEvent) => void;

export class MausHubEventBus {
  private readonly listeners = new Set<MausHubEventListener>();

  emit(event: MausHubEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors from core execution.
      }
    }
  }

  subscribe(listener: MausHubEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}
