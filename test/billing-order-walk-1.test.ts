// The order walk, part 1 of 8: the states STATE_GROUPS[0] names (test/order-walk.ts has the walk and its invariants).
import { STATE_GROUPS, describeWalk } from "./order-walk.ts";

describeWalk(1, STATE_GROUPS[0]!);
